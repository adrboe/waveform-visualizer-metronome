const canvas = document.getElementById("waveform");
const ctx = canvas.getContext("2d");

const toggleButton = document.getElementById("toggle");
const metronomeInput = document.getElementById("metronome");
const bpmInput = document.getElementById("bpm");
const beatsInput = document.getElementById("beats");
const subdivisionsInput = document.getElementById("subdivisions");
const delayInput = document.getElementById("delay");
const opacityFalloffInput = document.getElementById("opacityFalloff");
const status = document.getElementById("status");
const clickVolumeInput = document.getElementById("clickVolume");
const clickVolumeValue = document.getElementById("clickVolumeValue");
const waveformGainInput = document.getElementById("waveformGain");
const waveformGainValue = document.getElementById("waveformGainValue");

// Waveforms are kept separate from the guides so they can be faded.
const layer = document.createElement("canvas");
const layerCtx = layer.getContext("2d");

// List of colors used for drawing the waveform
const colors = [
    "#75e3d0",
    "#f9c74f",
    "#d436df",
    "#f28482",
    "#a29bfe"
];

let bpm = Number(bpmInput.value);
let beats = Number(beatsInput.value);
let subdivisions = Number(subdivisionsInput.value);;
let delayMs = Number(delayInput.value);
let opacityFalloff = Number(opacityFalloffInput.value);

let stream = null;
let audioContext = null;
let source = null;
let workletNode = null;
let animationId = null;

// States: stopped, starting, running.
let state = "stopped";
let startRequest = 0;

let width = 0;
let height = 0;
let columns = 1;

let samplesPerSweep = 1;
let sampleIndex = 0;
let colorIndex = 0;

let currentColumn = -1;
let columnMin = Infinity;
let columnMax = -Infinity;
let dirty = true;

// Metronome scheduling state.
let clickTimer = null;
let clickBus = null;
let clickOriginFrame = null;
let nextBeatIndex = 0;

let waveformShiftSamples = 0;

let waveformGain = Number(waveformGainInput.value);

// The worklet sends microphone samples to the page in batches,
// along with the audio frame at which each batch began.
// Its output is silent, so the microphone is not played back.
const workletCode = `
    class SampleCollector extends AudioWorkletProcessor {
    constructor() {
        super();
        this.buffer = new Float32Array(1024);
        this.position = 0;
        this.bufferStartFrame = 0;
    }

    process(inputs, outputs) {
        const input = inputs[0];
        const output = outputs[0];

        for (const channel of output) {
        channel.fill(0);
        }

        if (input && input[0]) {
        const samples = input[0];

        for (let i = 0; i < samples.length; i++) {
            if (this.position === 0) {
            this.bufferStartFrame = currentFrame + i;
            }

            this.buffer[this.position++] = samples[i];

            if (this.position === this.buffer.length) {
            this.port.postMessage(
                {
                samples: this.buffer,
                startFrame: this.bufferStartFrame
                },
                [this.buffer.buffer]
            );

            this.buffer = new Float32Array(1024);
            this.position = 0;
            }
        }
        }

        return true;
    }
    }

    registerProcessor("sample-collector", SampleCollector);
`;

function barDurationSeconds() {
    return 60 * beats / bpm;
}

function updateButton() {
    const active = state !== "stopped";

    toggleButton.classList.toggle("running", active);
    toggleButton.textContent = state === "starting"
    ? "Cancel start"
    : state === "running"
        ? "Stop"
        : "Start";
}

function updateWaveformShift() {
    const barMs = barDurationSeconds() * 1000;
    const wrappedMs = ((-delayMs % barMs)+ barMs) % barMs; //Not sure why + barMs) % barMs even does anything but otherwise it bugs a little

    waveformShiftSamples = Math.floor(
        wrappedMs / barMs * samplesPerSweep
    ) //% samplesPerSweep; //wrappedMs < barMs per design. The modulo operation is therefore unnecessary
}

// Stop scheduling and silence any clicks already scheduled.
function stopClicks() {
    if (clickTimer !== null) {
    clearInterval(clickTimer);
    clickTimer = null;
    }

    if (clickBus) {
    clickBus.disconnect();
    clickBus = null;
    }

    clickOriginFrame = null;
}

// Calculate beat positions from the bar length rather than repeatedly
// adding a rounded beat length, which would accumulate timing drift.
function beatFrame(index) {
    const bar = Math.floor(index / beats);
    const beat = index % beats;

    return clickOriginFrame
    + bar * samplesPerSweep
    + Math.round(beat * samplesPerSweep / beats);
}

function scheduleClick(time) {
    const oscillator = audioContext.createOscillator();
    const envelope = audioContext.createGain();

    oscillator.type = "sine";
    oscillator.frequency.value = 1000;

    // A short envelope avoids a harsh discontinuity.
    envelope.gain.setValueAtTime(0.0001, time);
    envelope.gain.exponentialRampToValueAtTime(0.25, time + 0.002);
    envelope.gain.exponentialRampToValueAtTime(0.0001, time + 0.035);

    oscillator.connect(envelope);
    envelope.connect(clickBus);

    oscillator.start(time);
    oscillator.stop(time + 0.04);

    oscillator.onended = () => {
    oscillator.disconnect();
    envelope.disconnect();
    };
}

function scheduleBeats() {
    if (!audioContext || clickOriginFrame === null || !clickBus) return;

    const sampleRate = audioContext.sampleRate;
    const earliestTime = audioContext.currentTime + 0.01;
    const earliestFrame = earliestTime * sampleRate;
    const horizon = audioContext.currentTime + 0.15;

    // If the timer was delayed, jump forward instead of playing
    // missed clicks or iterating over every missed beat.
    const elapsed = Math.max(0, earliestFrame - clickOriginFrame);
    const bar = Math.floor(elapsed / samplesPerSweep);
    const positionInBar = elapsed - bar * samplesPerSweep;
    const estimatedBeat = Math.floor(
    positionInBar * beats / samplesPerSweep
    );

    nextBeatIndex = Math.max(
    nextBeatIndex,
    bar * beats + estimatedBeat
    );

    while (beatFrame(nextBeatIndex) / sampleRate < earliestTime) {
    nextBeatIndex++;
    }

    while (beatFrame(nextBeatIndex) / sampleRate < horizon) {
    scheduleClick(beatFrame(nextBeatIndex) / sampleRate);
    nextBeatIndex++;
    }
}

// sampleIndex is the displayed bar position of the batch's first
// sample. This aligns clicks with the displayed beat grid.
function startClicksAtBatch(startFrame) {
    if (!metronomeInput.checked || clickOriginFrame !== null) return;

    clickOriginFrame = startFrame - sampleIndex;
    nextBeatIndex = 0;

    clickBus = audioContext.createGain();
    clickBus.gain.value = Number(clickVolumeInput.value) / 100;
    clickBus.connect(audioContext.destination);

    scheduleBeats();
    clickTimer = setInterval(scheduleBeats, 25);
}

function drawGuides() {
    const beatWidth = width / beats;
    const subdivisionSpacing = beatWidth / (subdivisions);

    // Draw subdivision lines
    // Subdivision lines are less prominent than beat lines.
    if (subdivisions > 1 && subdivisionSpacing >= 2) {
    ctx.beginPath();

    for (let beat = 0; beat < beats; beat++) {
        for (let sub = 1; sub < subdivisions; sub++) {
        const x = beat * beatWidth + sub * subdivisionSpacing;
        ctx.moveTo(x, 0);
        ctx.lineTo(x, height);
        }
    }

    ctx.strokeStyle = '#5573AA';//"#243047";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    }

    ctx.beginPath();

    // Draw beat lines
    for (let beat = 0; beat < beats; beat++) {
    const x = beat * beatWidth;
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
    }

    ctx.strokeStyle = '#C2C9D6';//"#52617c";
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // Center guide.
    ctx.beginPath();
    ctx.moveTo(0, height / 2);
    ctx.lineTo(width, height / 2);
    ctx.strokeStyle = "#34435d";
    ctx.lineWidth = 1;
    ctx.stroke();
}

function render() {
    ctx.clearRect(0, 0, width, height);
    drawGuides();
    ctx.drawImage(layer, 0, 0, width, height);
    dirty = false;
}

function renderLoop() {
    if (dirty) render();
    animationId = requestAnimationFrame(renderLoop);
}

function resetSweep() {
    stopClicks();
    layerCtx.clearRect(0, 0, width, height);

    samplesPerSweep = audioContext
    ? Math.max(
        1,
        Math.round(audioContext.sampleRate * barDurationSeconds())
        )
    : 1;

    // Shift the displayed phase. Modulo wraps the shift around the bar.
    const barMs = barDurationSeconds() * 1000;
    // Keep the sweep clock unshifted. Only the drawing position is shifted.
    sampleIndex = 0;
    updateWaveformShift();

    colorIndex = 0;
    currentColumn = -1;
    columnMin = Infinity;
    columnMax = -Infinity;
    dirty = true;
}

function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;

    width = rect.width;
    height = rect.height;
    columns = Math.max(1, Math.ceil(width));

    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    layer.width = canvas.width;
    layer.height = canvas.height;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    layerCtx.setTransform(dpr, 0, 0, dpr, 0, 0);

    resetSweep();
    render();
}

function drawColumn() {
    if (currentColumn < 0 || columnMin === Infinity) return;

    const x = currentColumn * width / columns;
    const columnWidth = width / columns;
    const clampSample = value => Math.max(-1, Math.min(1, value));

    const top = (1 - clampSample(columnMax * waveformGain)) * height / 2;
    const bottom = (1 - clampSample(columnMin * waveformGain)) * height / 2;

    layerCtx.fillStyle = colors[colorIndex];
    layerCtx.fillRect(
    x,
    top,
    columnWidth,
    Math.max(1, bottom - top)
    );

    dirty = true;
}

function fadeWaveform() {
    layerCtx.save();
    layerCtx.globalCompositeOperation = "destination-in";
    layerCtx.fillStyle =
    `rgba(0, 0, 0, ${1 - opacityFalloff / 100})`;
    layerCtx.fillRect(0, 0, width, height);
    layerCtx.restore();

    dirty = true;
}

function processSamples(samples) {
    for (let i = 0; i < samples.length; i++) {
    const shiftedIndex =
    (sampleIndex + waveformShiftSamples) % samplesPerSweep;

    const column = Math.min(
    columns - 1,
    Math.floor(shiftedIndex * columns / samplesPerSweep)
    );

    if (column !== currentColumn) {
        drawColumn();
        currentColumn = column;
        columnMin = Infinity;
        columnMax = -Infinity;
    }

    const value = samples[i];
    columnMin = Math.min(columnMin, value);
    columnMax = Math.max(columnMax, value);
    sampleIndex++;

    if (sampleIndex >= samplesPerSweep) {
        drawColumn();
        fadeWaveform();

        sampleIndex = 0;
        currentColumn = -1;
        columnMin = Infinity;
        columnMax = -Infinity;
        colorIndex = (colorIndex + 1) % colors.length;
    }
    }

    // Display the current column without waiting for it to finish.
    drawColumn();
}

function stopMicrophone(message = "Microphone stopped.") {
    startRequest++;
    state = "stopped";
    stopClicks();

    if (animationId !== null) {
    cancelAnimationFrame(animationId);
    animationId = null;
    }

    if (workletNode) {
    workletNode.port.onmessage = null;
    workletNode.disconnect();
    workletNode = null;
    }

    if (source) {
    source.disconnect();
    source = null;
    }

    if (stream) {
    stream.getTracks().forEach(track => track.stop());
    stream = null;
    }

    if (audioContext) {
    audioContext.close().catch(() => {});
    audioContext = null;
    }

    if (dirty) render();

    updateButton();
    status.textContent = message;
}

async function startMicrophone() {
    if (!navigator.mediaDevices?.getUserMedia) {
    status.textContent =
        "Microphone access is unavailable. Use HTTPS or localhost.";
    return;
    }

    const request = ++startRequest;
    state = "starting";
    updateButton();
    status.textContent = "Waiting for microphone permission…";

    try {
    const newStream = await navigator.mediaDevices.getUserMedia({
        audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false
        }
    });

    if (request !== startRequest) {
        newStream.getTracks().forEach(track => track.stop());
        return;
    }

    stream = newStream;

    const AudioContextClass =
        window.AudioContext || window.webkitAudioContext;

    if (!AudioContextClass) {
        throw new Error("This browser does not support Web Audio.");
    }

    audioContext = new AudioContextClass();

    if (!audioContext.audioWorklet) {
        throw new Error("This browser does not support AudioWorklet.");
    }

    const blob = new Blob([workletCode], {
        type: "application/javascript"
    });
    const workletUrl = URL.createObjectURL(blob);
    //const workletUrl = "./audio_worklet.js";

    try {
        await audioContext.audioWorklet.addModule("audio_worklet.js");
        //await audioContext.audioWorklet.addModule(workletUrl);
    } finally {
        //URL.revokeObjectURL(workletUrl);
    }

    if (request !== startRequest) return;

    await audioContext.resume();

    if (request !== startRequest) return;

    source = audioContext.createMediaStreamSource(stream);
    workletNode = new AudioWorkletNode(
        audioContext,
        "sample-collector"
    );

    workletNode.port.onmessage = event => {
        const { samples, startFrame } = event.data;

        startClicksAtBatch(startFrame);
        processSamples(samples);
    };

    source.connect(workletNode);
    workletNode.connect(audioContext.destination);

    stream.getAudioTracks()[0].addEventListener("ended", () => {
        if (request === startRequest) {
        stopMicrophone("The microphone became unavailable.");
        }
    });

    resetSweep();
    state = "running";
    updateButton();

    animationId = requestAnimationFrame(renderLoop);
    status.textContent = "Listening to your microphone.";
    } catch (error) {
    if (request !== startRequest) return;

    const message = error.name === "NotAllowedError"
        ? "Microphone permission was denied. Check your browser permissions."
        : `Could not start the microphone: ${error.message}`;

    stopMicrophone(message);
    }
}

function toggleMicrophone() {
    if (state === "stopped") {
    startMicrophone();
    } else {
    stopMicrophone();
    }
}

function resetAfterSettingChange() {
    resetSweep();

    if (state !== "running") {
    render();
    }

    status.textContent = state === "running"
    ? "Settings changed. Starting a new sweep."
    : "Settings changed. Start the microphone when ready.";
}

metronomeInput.addEventListener("change", () => {
    // If enabled, the next sample batch establishes the timing again.
    stopClicks();
    status.textContent = metronomeInput.checked
    ? "Beat clicks enabled."
    : "Beat clicks disabled.";
});

bpmInput.addEventListener("change", () => {
    const value = Number(bpmInput.value);

    if (
    bpmInput.value === "" ||
    !bpmInput.checkValidity() ||
    !Number.isFinite(value)
    ) {
    bpmInput.value = bpm;
    status.textContent = "Enter a BPM between 1 and 400.";
    return;
    }

    bpm = value;
    resetAfterSettingChange();
});

beatsInput.addEventListener("change", () => {
    const value = Number(beatsInput.value);

    if (
    beatsInput.value === "" ||
    !beatsInput.checkValidity() ||
    !Number.isSafeInteger(value)
    ) {
    beatsInput.value = beats;
    status.textContent = "Enter a whole number of beats from 1 to 64.";
    return;
    }

    beats = value;
    resetAfterSettingChange();
});

subdivisionsInput.addEventListener("change", () => {
    const value = Number(subdivisionsInput.value);

    if (
    subdivisionsInput.value === "" ||
    !subdivisionsInput.checkValidity() ||
    !Number.isSafeInteger(value) ||
    value < 0
    ) {
    subdivisionsInput.value = subdivisions;
    status.textContent =
        "Enter a positive whole number of subdivision lines.";
    return;
    }

    subdivisions = value;
    dirty = true;
    render();
    status.textContent = "Subdivision guides updated.";
});

clickVolumeInput.addEventListener("input", () => {
    const volume = Number(clickVolumeInput.value) / 100;
    clickVolumeValue.textContent = `${clickVolumeInput.value}%`;

    if (clickBus && audioContext) {
        // Smooth changes to avoid abrupt volume jumps.
        clickBus.gain.setTargetAtTime(
        volume,
        audioContext.currentTime,
        0.01
        );
    }
});

waveformGainInput.addEventListener("input", () => {
    waveformGain = Number(waveformGainInput.value);
    waveformGainValue.textContent = `${waveformGain.toFixed(1)}×`;

    // Clear the old drawing so it doesn't mix different gain levels.
    layerCtx.clearRect(0, 0, width, height);
    currentColumn = -1;
    columnMin = Infinity;
    columnMax = -Infinity;
    dirty = true;

    if (state !== "running") {
        render();
    }
});

delayInput.addEventListener("change", () => {
    const value = Number(delayInput.value);

    if (
        delayInput.value === "" ||
        !delayInput.checkValidity() ||
        !Number.isFinite(value)
    ) {
        delayInput.value = delayMs;
        status.textContent = "Enter a valid shift in milliseconds.";
        return;
    }

    delayMs = value;
    updateWaveformShift();

    // Clear the old waveform, but keep the sweep and metronome clocks running.
    layerCtx.clearRect(0, 0, width, height);
    currentColumn = -1;
    columnMin = Infinity;
    columnMax = -Infinity;
    dirty = true;

    if (state !== "running") {
        render();
    }

    status.textContent = "Waveform shift updated; beat timing unchanged.";
});

opacityFalloffInput.addEventListener("change", () => {
    const value = Number(opacityFalloffInput.value);

    if (
    opacityFalloffInput.value === "" ||
    !opacityFalloffInput.checkValidity() ||
    !Number.isInteger(value)
    ) {
    opacityFalloffInput.value = opacityFalloff;
    status.textContent = "Enter a whole percentage from 0 to 100.";
    return;
    }

    opacityFalloff = value;
    status.textContent =
    "Opacity falloff updated for subsequent sweeps.";
});

toggleButton.addEventListener("click", toggleMicrophone);

window.addEventListener("keydown", event => {
    if (event.code !== "Space" || event.repeat) return;

    const target = event.target;

    // Do not interfere with form controls or editable content.
    if (
    target instanceof HTMLElement &&
    (
        target.matches("input, textarea, select") ||
        target.isContentEditable
    )
    ) {
    return;
    }

    event.preventDefault();
    toggleMicrophone();
});

window.addEventListener("pagehide", () => stopMicrophone());
window.addEventListener("resize", resizeCanvas);

resizeCanvas();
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
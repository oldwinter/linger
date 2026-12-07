package voice

import "context"

// AudioFrame is one captured or decoded chunk of interleaved float32 PCM samples.
type AudioFrame struct {
	Samples    []float32
	SampleRate int
	Channels   int
}

// AudioCapture streams microphone PCM frames from the active OS input device.
type AudioCapture interface {
	ReadFrame(ctx context.Context) (AudioFrame, error)
	Close() error
}

// AudioPlayback plays decoded remote PCM audio on the active OS output device.
type AudioPlayback interface {
	WriteSamples(samples []float32, sampleRate, channels int) error
	SetMuted(muted bool)
	Close() error
}

// AudioDevice opens native (or test loopback) microphone capture and speaker playback streams.
type AudioDevice interface {
	OpenCapture(ctx context.Context, sampleRate, channels, frameSamples int) (AudioCapture, error)
	OpenPlayback(ctx context.Context, sampleRate, channels int) (AudioPlayback, error)
}

func adaptPCM(in []float32, inRate, inCh, outRate, outCh int) []float32 {
	if inCh <= 0 {
		inCh = 1
	}
	if outCh <= 0 {
		outCh = 1
	}
	if inRate <= 0 {
		inRate = outRate
	}
	inFrames := len(in) / inCh
	if inFrames == 0 {
		return nil
	}
	// Channel remix first.
	chOut := in
	if inCh != outCh {
		chOut = make([]float32, inFrames*outCh)
		for f := 0; f < inFrames; f++ {
			if inCh == 1 && outCh == 2 {
				s := in[f]
				chOut[2*f] = s
				chOut[2*f+1] = s
			} else if inCh >= 2 && outCh == 1 {
				chOut[f] = 0.5 * (in[f*inCh] + in[f*inCh+1])
			} else {
				for c := 0; c < outCh; c++ {
					srcC := c
					if srcC >= inCh {
						srcC = inCh - 1
					}
					chOut[f*outCh+c] = in[f*inCh+srcC]
				}
			}
		}
	}
	if inRate == outRate {
		return chOut
	}
	outFrames := int(int64(inFrames) * int64(outRate) / int64(inRate))
	if outFrames <= 0 {
		return nil
	}
	out := make([]float32, outFrames*outCh)
	ratio := float64(inFrames) / float64(outFrames)
	for f := 0; f < outFrames; f++ {
		pos := float64(f) * ratio
		i0 := int(pos)
		i1 := i0 + 1
		if i1 >= inFrames {
			i1 = inFrames - 1
		}
		frac := float32(pos - float64(i0))
		for c := 0; c < outCh; c++ {
			a := chOut[i0*outCh+c]
			b := chOut[i1*outCh+c]
			out[f*outCh+c] = a + (b-a)*frac
		}
	}
	return out
}

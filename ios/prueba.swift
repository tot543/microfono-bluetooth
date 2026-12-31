// Prueba en GitHub antes de compilar: voz cantada + parlante simulado en bucle.
import Foundation

@main
struct Prueba {
    static func main() {
        var ok = true
        for (loop, move) in [(0.0, 0.0), (0.25, 3.0), (0.5, 3.0), (0.8, 0.0), (1.25, 3.0)] {
            let r = run(loop: Float(loop), move: move)
            print(String(format: "bucle %.2f mov %.0f  eco %.1f dB  voz %.1f dB  bajó %.0f dB  CPU %.1f %%",
                         loop, move, r.echo, r.voice, r.reduction, r.cpu))
            if r.echo.isNaN || r.cpu > 60 { ok = false }
            if loop <= 0.5 && (r.echo > -18 || abs(r.voice) > 4) { ok = false }
        }
        if !ok { print("::error::El anti-eco no pasó la prueba"); exit(1) }
    }

    static func run(loop: Float, move: Double) -> (echo: Float, voice: Float, reduction: Float, cpu: Double) {
        let sr = 48000, seconds = 26, total = sr * seconds
        var seed: UInt32 = 5
        func rnd() -> Float { seed = seed &* 1664525 &+ 1013904223; return Float(seed) / 4294967296 }

        // Notas de 0,4–1,6 s con vibrato; frase de 6 s y pausa de 2 s.
        var voice = [Float](repeating: 0, count: total)
        let scale: [Float] = [147, 165, 185, 196, 220, 247, 262, 294]
        let vowels: [[Float]] = [[700, 1200, 2600], [400, 2000, 2800], [450, 900, 2500], [300, 2200, 3000]]
        var end = 0, len = 1, f0: Float = 200, ph: Float = 0
        var co = [(Float, Float)](), z = [(Float, Float)](), top: Float = 0
        for n in 0..<total {
            if n >= end {
                len = Int((0.4 + 1.2 * rnd()) * Float(sr)); end = n + len
                f0 = scale[Int(rnd() * 7.99)]
                let v = vowels[Int(rnd() * 3.99)] + [4000, 7000]
                co = v.enumerated().map { i, f in
                    let r = expf(-.pi * (90 + Float(i) * 60) / Float(sr))
                    return (2 * r * cosf(2 * .pi * f / Float(sr)), -r * r)
                }
                z = Array(repeating: (0, 0), count: 5)
            }
            let t = Double(n) / Double(sr)
            ph += f0 * (1 + 0.012 * Float(sin(2 * .pi * 5.5 * t))) / Float(sr)
            var s: Float = 0
            if ph >= 1 { ph -= 1; s = 1 }
            var v: Float = 0
            for i in 0..<5 {
                let y = s + co[i].0 * z[i].0 + co[i].1 * z[i].1
                z[i] = (y, z[i].0); v += y
            }
            let a = Float(len - (end - n)) / Float(sr), b = Float(end - n) / Float(sr)
            voice[n] = t.truncatingRemainder(dividingBy: 8) < 6 ? v * min(1, a / 0.05, b / 0.08) : 0
            top = max(top, abs(voice[n]))
        }
        for n in 0..<total { voice[n] = n < Int(2.8 * Double(sr)) ? 0 : voice[n] * 0.35 / top }

        var room = [(Int, Float)](), energy: Float = 0
        for i in stride(from: 0, to: 5760, by: 37) {
            let v = (i == 0 ? 1 : (rnd() - 0.5) * 0.5) * expf(-Float(i) / 1440)
            room.append((i, v)); energy += v * v
        }
        room = room.map { ($0.0, $0.1 / energy.squareRoot()) }

        let dsp = AntiEcho(sampleRate: Double(sr))
        var spk = [Float](repeating: 0, count: total + 256)
        var inp = [Float](repeating: 0, count: 128), out = inp
        var spent = 0.0
        for n in stride(from: 0, to: total - 128, by: 128) {
            for i in 0..<128 {
                var echo: Float = 0
                for (k, v) in room {
                    let w = n > 4 * sr ? sin(1.885 * Double(n + i) / Double(sr) + Double(k)) * move : 0
                    let j = Double(n + i - 9600 - k) + w, q = Int(j.rounded(.down))
                    if q >= 0 { let f = Float(j - Double(q)); echo += (spk[q] * (1 - f) + spk[q + 1] * f) * v }
                }
                inp[i] = voice[n + i] + loop * echo + (rnd() - 0.5) * 0.0006
            }
            let t0 = DispatchTime.now().uptimeNanoseconds
            dsp.process(inp, &out)
            spent += Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e9
            for i in 0..<128 { spk[n + i] = out[i] }
        }
        func db(_ s: [Float], _ a: Double, _ b: Double) -> Float {
            var sum = 0.0, c = 0.0
            for n in (8 * sr)..<(total - 256) {
                let q = (Double(n) / Double(sr)).truncatingRemainder(dividingBy: 8)
                if q >= a && q < b { sum += Double(s[n] * s[n]); c += 1 }
            }
            return Float(10 * log10(sum / c + 1e-12))
        }
        return (db(spk, 6.1, 7.8) - db(spk, 0.2, 5.9), db(spk, 0.2, 5.9) - db(voice, 0.2, 5.9),
                dsp.reduction, spent / Double(seconds) * 100)
    }
}

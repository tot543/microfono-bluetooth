// Anti-eco: aprende cómo vuelve el parlante al micrófono y lo resta de la voz.
// 1. Al encender emite un «shhh» conocido (~2 s) y mide parlante → sala → micrófono.
// 2. Mientras cantas sigue ajustándose (filtro de Kalman por particiones).
// 3. Sube el tono 5 Hz para que la voz no se confunda con su propio retorno.
// 4. Si aun así se acopla, baja la voz poco a poco hasta que deja de hacerlo.
import Foundation

private let B = 128
private let N = 256
private let CAL = 32768
private let CAL_REPEATS = 3

private func fft(_ re: UnsafeMutablePointer<Float>, _ im: UnsafeMutablePointer<Float>, _ n: Int,
                 _ cosT: UnsafePointer<Float>, _ sinT: UnsafePointer<Float>, inverse: Bool) {
    var j = 0
    for i in 1..<n {
        var bit = n >> 1
        while j & bit != 0 { j ^= bit; bit >>= 1 }
        j ^= bit
        if i < j {
            let a = re[i]; re[i] = re[j]; re[j] = a
            let b = im[i]; im[i] = im[j]; im[j] = b
        }
    }
    var len = 2
    while len <= n {
        let half = len >> 1, step = n / len
        var i = 0
        while i < n {
            for k in 0..<half {
                let wr = cosT[k * step]
                let wi = inverse ? sinT[k * step] : -sinT[k * step]
                let a = i + k, b = a + half
                let xr = re[b] * wr - im[b] * wi
                let xi = re[b] * wi + im[b] * wr
                re[b] = re[a] - xr; im[b] = im[a] - xi
                re[a] += xr; im[a] += xi
            }
            i += len
        }
        len <<= 1
    }
    if inverse {
        let s = 1 / Float(n)
        for i in 0..<n { re[i] *= s; im[i] *= s }
    }
}

private func table(_ n: Int, _ f: (Double) -> Double) -> UnsafeMutablePointer<Float> {
    let p = UnsafeMutablePointer<Float>.allocate(capacity: n / 2)
    for i in 0..<(n / 2) { p[i] = Float(f(2 * Double.pi * Double(i) / Double(n))) }
    return p
}

private func zeros(_ n: Int, _ v: Float = 0) -> UnsafeMutablePointer<Float> {
    let p = UnsafeMutablePointer<Float>.allocate(capacity: n)
    p.initialize(repeating: v, count: n)
    return p
}

private struct Biquad {
    var b0: Float = 1, b1: Float = 0, b2: Float = 0, a1: Float = 0, a2: Float = 0
    var z1: Float = 0, z2: Float = 0

    enum Kind { case lowPass, highPass, peak, shelf }

    init(_ kind: Kind, _ freq: Double, _ db: Double, _ q: Double, _ rate: Double) {
        let g = pow(10, db / 40), w = 2 * Double.pi * freq / rate
        let c = cos(w), al = sin(w) / (2 * q)
        var b: [Double], a: [Double]
        switch kind {
        case .lowPass:
            b = [(1 - c) / 2, 1 - c, (1 - c) / 2]; a = [1 + al, -2 * c, 1 - al]
        case .highPass:
            b = [(1 + c) / 2, -(1 + c), (1 + c) / 2]; a = [1 + al, -2 * c, 1 - al]
        case .peak:
            b = [1 + al * g, -2 * c, 1 - al * g]; a = [1 + al / g, -2 * c, 1 - al / g]
        case .shelf:
            let s = 2 * g.squareRoot() * al
            let p = g + 1, m = g - 1
            b = [g * (p + m * c + s), -2 * g * (m + p * c), g * (p + m * c - s)]
            a = [p - m * c + s, 2 * (m - p * c), p - m * c - s]
        }
        b0 = Float(b[0] / a[0]); b1 = Float(b[1] / a[0]); b2 = Float(b[2] / a[0])
        a1 = Float(a[1] / a[0]); a2 = Float(a[2] / a[0])
    }

    @inline(__always) mutating func run(_ x: Float) -> Float {
        let y = b0 * x + z1
        z1 = b1 * x - a1 * y + z2
        z2 = b2 * x - a2 * y
        return y
    }
}

// Pasatodo de 2.º orden: cuatro en serie forman media red de Hilbert.
private struct AllPass {
    let c: Float
    var x1: Float = 0, x2: Float = 0, y1: Float = 0, y2: Float = 0
    init(_ v: Float) { c = v * v }
    @inline(__always) mutating func run(_ x: Float) -> Float {
        let y = c * (x + y2) - x2
        x2 = x1; x1 = x; y2 = y1; y1 = y
        return y
    }
}

final class AntiEcho {
    // Ajustes: los cambia la pantalla, los lee el audio.
    var gain: Float = 1
    var clear = true
    // Estado para la pantalla.
    private(set) var calibrating = true
    private(set) var level: Float = 0
    private(set) var reduction: Float = 0 // dB que bajó sola por acople

    private let rate: Float
    private let parts: Int, bins: Int
    private let cosN = table(N, cos), sinN = table(N, sin)
    private let cosC = table(CAL, cos), sinC = table(CAL, sin)
    private let Xr, Xi, Wr, Wi, P: UnsafeMutablePointer<Float>
    private let psd, den: UnsafeMutablePointer<Float>
    private let re = zeros(N), im = zeros(N), Er = zeros(N), Ei = zeros(N), ref = zeros(N)
    private let x = zeros(B), e = zeros(B)
    private var head = 0, constrainAt = 0
    private var filters: [Biquad], eq: [Biquad]
    private var ap: [AllPass]
    private var delayed: Float = 0, phase: Float = 0
    private var powE: Float = 0, powY: Float = 0
    private var gate: Float = 1, limit: Float = 1, guardGain: Float = 1
    private var loud: Float = 0, peak: Float = 0, squeezed: Float = 0
    private var env: Float = 0, dyn: Float = 1, voiceDb: Float = -30
    private var hold = 0

    private let calOut = zeros(CAL), calRec = zeros(CAL), calRe = zeros(CAL), calIm = zeros(CAL), calXi = zeros(CAL)
    private var calPos = 0
    private let calEnd: Int

    init(sampleRate: Double) {
        rate = Float(sampleRate)
        parts = Int((0.5 * sampleRate / Double(B)).rounded(.up))
        bins = min(N / 2, Int((16000 * Double(N) / sampleRate).rounded(.up)) + 1)
        let size = parts * bins
        Xr = zeros(size); Xi = zeros(size); Wr = zeros(size); Wi = zeros(size); P = zeros(size, 1e-4)
        psd = zeros(bins, 1e-4); den = zeros(bins)
        filters = [Biquad(.lowPass, 9500, 0, 0.541, sampleRate), Biquad(.lowPass, 9500, 0, 1.307, sampleRate),
                   Biquad(.highPass, 100, 0, 0.707, sampleRate)]
        eq = [Biquad(.peak, 280, -4, 0.9, sampleRate), Biquad(.peak, 3200, 2.5, 0.8, sampleRate),
              Biquad(.shelf, 7000, 1.5, 0.707, sampleRate)]
        ap = [0.6923878, 0.9360654322959, 0.9882295226860, 0.9987488452737,
              0.4021921162426, 0.8561710882420, 0.9722909545651, 0.9952884791278].map { AllPass($0) }
        calEnd = CAL * CAL_REPEATS + Int((0.5 * sampleRate / Double(B)).rounded(.up)) * B
        prepareCalibration(sampleRate)
    }

    deinit {
        for p in [cosN, sinN, cosC, sinC, Xr, Xi, Wr, Wi, P, psd, den, re, im, Er, Ei, ref, x, e,
                  calOut, calRec, calRe, calIm, calXi] { p.deallocate() }
    }

    func userChangedGain() { reduction = 0; squeezed = 0 }

    // Señal periódica de espectro conocido: basta dividir espectros para medir la sala.
    private func prepareCalibration(_ sampleRate: Double) {
        let lo = Int((60 * Double(CAL) / sampleRate).rounded(.up))
        let hi = min(CAL / 2 - 1, Int(15000 * Double(CAL) / sampleRate))
        for k in lo...hi {
            let ph = Float.random(in: 0..<(2 * .pi))
            let mag = min(1, (Float(1000 * Double(CAL) / sampleRate) / Float(k)).squareRoot() + 0.25)
            calRe[k] = mag * cosf(ph); calIm[k] = mag * sinf(ph)
            calRe[CAL - k] = calRe[k]; calIm[CAL - k] = -calIm[k]
        }
        fft(calRe, calIm, CAL, cosC, sinC, inverse: true)
        var sum: Float = 0
        for i in 0..<CAL { sum += calRe[i] * calRe[i] }
        let scale = 0.09 / (sum / Float(CAL)).squareRoot()
        for i in 0..<CAL { calOut[i] = max(-0.45, min(0.45, calRe[i] * scale)) }
    }

    private func finishCalibration() {
        for i in 0..<CAL { calRe[i] = calOut[i]; calXi[i] = 0; calRec[i] /= Float(CAL_REPEATS - 1); calIm[i] = 0 }
        fft(calRe, calXi, CAL, cosC, sinC, inverse: false)
        fft(calRec, calIm, CAL, cosC, sinC, inverse: false)
        var mean: Float = 0
        for k in 0..<CAL { mean += calRe[k] * calRe[k] + calXi[k] * calXi[k] }
        let reg = 1e-3 * mean / Float(CAL)
        for k in 0..<CAL {
            let xr = calRe[k], xi = calXi[k], yr = calRec[k], yi = calIm[k]
            let d = xr * xr + xi * xi + reg
            calRec[k] = (yr * xr + yi * xi) / d
            calIm[k] = (yi * xr - yr * xi) / d
        }
        fft(calRec, calIm, CAL, cosC, sinC, inverse: true)
        for p in 0..<parts {
            for i in 0..<N { re[i] = 0; im[i] = 0 }
            for i in 0..<B where (p + 1) * B + i < CAL { re[i] = calRec[(p + 1) * B + i] }
            fft(re, im, N, cosN, sinN, inverse: false)
            for k in 0..<bins { Wr[p * bins + k] = re[k]; Wi[p * bins + k] = im[k] }
        }
    }

    private func toTime() {
        im[0] = 0
        for k in 1..<bins { re[N - k] = re[k]; im[N - k] = -im[k] }
        fft(re, im, N, cosN, sinN, inverse: true)
    }

    private func cancel() {
        for i in 0..<N { re[i] = ref[i]; im[i] = 0 }
        fft(re, im, N, cosN, sinN, inverse: false)
        head = (head + parts - 1) % parts
        for k in 0..<bins { Xr[head * bins + k] = re[k]; Xi[head * bins + k] = im[k] }

        for i in 0..<N { re[i] = 0; im[i] = 0 }
        for p in 0..<parts {
            let a = ((head + p) % parts) * bins, w = p * bins
            let xr = Xr + a, xi = Xi + a, wr = Wr + w, wi = Wi + w
            for k in 0..<bins {
                re[k] += xr[k] * wr[k] - xi[k] * wi[k]
                im[k] += xr[k] * wi[k] + xi[k] * wr[k]
            }
        }
        toTime()

        var sumX: Float = 0, sumE: Float = 0, sumY: Float = 0
        for i in 0..<B {
            let y = re[B + i]
            e[i] = x[i] - y
            sumX += x[i] * x[i]; sumE += e[i] * e[i]; sumY += y * y
        }
        // Si restar empeora la señal, el modelo está mal: se olvida en parte.
        if sumE > 4 * sumX + 1e-7 {
            for i in 0..<(parts * bins) { Wr[i] *= 0.7; Wi[i] *= 0.7 }
            for i in 0..<B { e[i] = x[i] }
            sumE = sumX
        }
        powE += 0.12 * (sumE / Float(B) - powE)
        powY = max(sumY / Float(B), powY * 0.956)
        if calibrating || sumX < 1e-10 { return }

        for i in 0..<B { Er[i] = 0; Er[B + i] = e[i] }
        for i in 0..<N { Ei[i] = 0 }
        fft(Er, Ei, N, cosN, sinN, inverse: false)
        for k in 0..<bins {
            let pe = Er[k] * Er[k] + Ei[k] * Ei[k]
            psd[k] += (pe > psd[k] ? 0.3 : 0.06) * (pe - psd[k])
            den[k] = 2 * psd[k] + 1e-7
        }
        for p in 0..<parts {
            let xr = Xr + ((head + p) % parts) * bins, xi = Xi + ((head + p) % parts) * bins, pp = P + p * bins
            for k in 0..<bins { den[k] += (xr[k] * xr[k] + xi[k] * xi[k]) * pp[k] }
        }
        let keep: Float = 0.99995
        for p in 0..<parts {
            let a = ((head + p) % parts) * bins, w = p * bins
            let xr = Xr + a, xi = Xi + a, wr = Wr + w, wi = Wi + w, pp = P + w
            for k in 0..<bins {
                let mu = pp[k] / den[k]
                wr[k] += mu * (xr[k] * Er[k] + xi[k] * Ei[k])
                wi[k] += mu * (xr[k] * Ei[k] - xi[k] * Er[k])
                let w2 = wr[k] * wr[k] + wi[k] * wi[k]
                pp[k] = keep * (1 - 0.5 * mu * (xr[k] * xr[k] + xi[k] * xi[k])) * pp[k] + (1 - keep) * w2 + 1e-9
            }
        }
        for _ in 0..<4 {
            let w = constrainAt * bins
            constrainAt = (constrainAt + 1) % parts
            for i in 0..<N { re[i] = 0; im[i] = 0 }
            for k in 0..<bins { re[k] = Wr[w + k]; im[k] = Wi[w + k] }
            toTime()
            for i in 0..<N { im[i] = 0; if i >= B { re[i] = 0 } }
            fft(re, im, N, cosN, sinN, inverse: false)
            for k in 0..<bins { Wr[w + k] = re[k]; Wi[w + k] = im[k] }
        }
    }

    // Empareja el volumen y silencia el micrófono cuando nadie canta.
    private func dynamics() -> Float {
        var sum: Float = 0
        for i in 0..<B { sum += e[i] * e[i] }
        let rms = (sum / Float(B)).squareRoot()
        env += (rms > env ? 0.3 : 0.02) * (rms - env)
        let db = 20 * log10f(env + 1e-6)
        let floor = max(-66, min(-44, voiceDb - 26))
        hold = db > floor ? Int(0.35 * rate / Float(B)) : max(0, hold - 1)
        if db > floor { voiceDb += (db > voiceDb ? 0.02 : 0.0006) * (db - voiceDb) }
        var target: Float = db > -16 ? 1 - (db + 16) * 0.6 : 1
        if hold == 0 { target -= min(24, (floor - db) * 2 + 6) }
        let lin = powf(10, target / 20)
        return dyn + (lin > dyn ? 0.25 : 0.06) * (lin - dyn)
    }

    private func watch(_ rms: Float) {
        let perSecond = rate / Float(B)
        peak = rms > peak ? rms : peak * 0.97 + rms * 0.03
        loud = rms > 0.2 && rms > peak * 0.6 ? loud + 1 : max(0, loud - 6)
        // Limitador trabajando casi todo el rato = demasiado volumen o acople.
        squeezed += ((limit < 0.75 ? 1 : 0) - squeezed) / (1.5 * perSecond)
        if loud > 0.6 * perSecond || squeezed > 0.6 {
            guardGain = max(0.25, guardGain * 0.6)
            loud = 0; squeezed = 0
            reduction = min(18, reduction + 3)
            for i in 0..<(parts * bins) { P[i] = max(P[i], 0.003) }
        } else {
            guardGain = min(1, guardGain * (1 + 0.5 / perSecond))
        }
    }

    // Un bloque de 128 muestras: micrófono → parlante.
    func process(_ input: UnsafePointer<Float>, _ output: UnsafeMutablePointer<Float>) {
        for i in 0..<B { x[i] = filters[2].run(filters[1].run(filters[0].run(input[i]))) }
        cancel()

        let target = min(1, max(0.03, 1.25 - 0.5 * powY / (powE + 1e-9)))
        let g0 = gate, d0 = dyn
        gate += (target > gate ? 0.35 : 0.12) * (target - gate)
        dyn = dynamics()
        let total = gain * guardGain * powf(10, -reduction / 20)
        let inc = 2 * Float.pi * 5 / rate
        var sum: Float = 0
        for i in 0..<B {
            let t = Float(i + 1) / Float(B)
            var v = e[i]
            if clear { v = eq[2].run(eq[1].run(eq[0].run(v))) }
            v *= d0 + (dyn - d0) * t
            let a = delayed
            delayed = ap[3].run(ap[2].run(ap[1].run(ap[0].run(v))))
            let b = ap[7].run(ap[6].run(ap[5].run(ap[4].run(v))))
            phase += inc
            if phase > .pi { phase -= 2 * .pi }
            var y = (a * cosf(phase) + b * sinf(phase)) * (g0 + (gate - g0) * t) * total
            if calPos >= 0 {
                let at = calPos + i
                if at >= CAL && at < CAL * CAL_REPEATS { calRec[at % CAL] += x[i] }
                y = at < CAL * CAL_REPEATS ? calOut[at % CAL] : 0
            }
            let mag = abs(y) * limit
            if mag > 0.7 { limit *= 0.7 / mag } else { limit += (1 - limit) * 0.0002 }
            y *= limit
            output[i] = y
            sum += y * y
        }
        for i in 0..<B { ref[i] = ref[B + i]; ref[B + i] = output[i] }
        let rms = (sum / Float(B)).squareRoot()
        level += (rms > level ? 0.5 : 0.05) * (rms - level)
        if calPos >= 0 {
            calPos += B
            if calPos == CAL * CAL_REPEATS { finishCalibration() }
            if calPos >= calEnd { calPos = -1; calibrating = false }
        } else {
            watch(rms)
        }
    }
}

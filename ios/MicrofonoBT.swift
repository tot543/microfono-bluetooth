// Micrófono BT — app nativa para iPhone.
// Usa siempre el micrófono del iPhone y envía la voz al parlante por A2DP
// (calidad de música), mezclada con lo que suene en otras apps.
import AVFoundation
import SwiftUI
import WebKit

@main
struct MicrofonoBTApp: App {
    @StateObject private var mic = Mic()
    var body: some Scene {
        WindowGroup {
            ContentView().environmentObject(mic).preferredColorScheme(.dark)
        }
    }
}

final class Mic: ObservableObject {
    @Published var active = false
    @Published var level: Float = 0
    @Published var input = "—"
    @Published var output = "—"
    @Published var message = ""

    // Ajustes (se guardan)
    @Published var volume: Double { didSet { save("volume", volume); apply() } }
    @Published var cut: Double { didSet { save("cut", cut); apply() } }
    @Published var clear: Bool { didSet { UserDefaults.standard.set(clear, forKey: "clear"); apply() } }
    @Published var lowerMusic: Bool {
        didSet {
            UserDefaults.standard.set(lowerMusic, forKey: "lowerMusic")
            if active { restart() }
        }
    }

    private var engine: AVAudioEngine?
    private var eq: AVAudioUnitEQ?
    private var dynamics: AVAudioUnitEffect?
    private var limiter: AVAudioUnitEffect?
    private let session = AVAudioSession.sharedInstance()
    private var restarting = false

    init() {
        let d = UserDefaults.standard
        volume = d.object(forKey: "volume") as? Double ?? 6
        cut = d.object(forKey: "cut") as? Double ?? 40
        clear = d.object(forKey: "clear") as? Bool ?? true
        lowerMusic = d.object(forKey: "lowerMusic") as? Bool ?? true

        let center = NotificationCenter.default
        center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
            guard let self = self else { return }
            self.readRoute()
            let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0
            let reason = AVAudioSession.RouteChangeReason(rawValue: raw)
            if self.active, reason == .newDeviceAvailable || reason == .oldDeviceUnavailable { self.restart() }
        }
        center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
            guard let self = self, self.active, note.object as? AVAudioEngine === self.engine else { return }
            self.restart()
        }
        center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            guard let self = self, self.active else { return }
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt ?? 0
            if AVAudioSession.InterruptionType(rawValue: raw) == .ended { self.restart() }
        }
    }

    private func save(_ key: String, _ value: Double) { UserDefaults.standard.set(value, forKey: key) }

    func toggle() {
        if active { stop(); return }
        AVAudioSession.sharedInstance().requestRecordPermission { ok in
            DispatchQueue.main.async {
                if ok { self.start() } else {
                    self.message = "Falta el permiso: Ajustes → Micrófono BT → Micrófono."
                }
            }
        }
    }

    private func start() {
        do {
            // Sin .allowBluetooth (manos libres): así el parlante queda en modo música.
            var options: AVAudioSession.CategoryOptions = [.allowBluetoothA2DP, .allowAirPlay, .mixWithOthers]
            if lowerMusic { options.insert(.duckOthers) }
            try session.setCategory(.playAndRecord, mode: .default, options: options)
            try? session.setPreferredIOBufferDuration(0.005)
            try session.setActive(true)
            if let phone = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
                try? session.setPreferredInput(phone)
            }

            let engine = AVAudioEngine()
            let format = engine.inputNode.outputFormat(forBus: 0)
            guard format.sampleRate > 0, format.channelCount > 0 else {
                throw NSError(domain: "mic", code: 1, userInfo: [NSLocalizedDescriptionKey: "el micrófono no está disponible"])
            }
            let eq = AVAudioUnitEQ(numberOfBands: 4)
            let dynamics = Mic.effect(kAudioUnitSubType_DynamicsProcessor)
            let limiter = Mic.effect(kAudioUnitSubType_PeakLimiter)
            [eq, dynamics, limiter].forEach { engine.attach($0) }
            engine.connect(engine.inputNode, to: dynamics, format: format)
            engine.connect(dynamics, to: eq, format: format)
            engine.connect(eq, to: limiter, format: format)
            engine.connect(limiter, to: engine.mainMixerNode, format: format)

            limiter.installTap(onBus: 0, bufferSize: 2048, format: nil) { [weak self] buffer, _ in
                guard let data = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return }
                var sum: Float = 0
                for i in 0..<Int(buffer.frameLength) { sum += data[i] * data[i] }
                let db = 10 * log10(sum / Float(buffer.frameLength) + 1e-9)
                let value = max(0, min(1, (db + 55) / 50))
                DispatchQueue.main.async { self?.level = value }
            }

            self.engine = engine
            self.eq = eq
            self.dynamics = dynamics
            self.limiter = limiter
            apply()
            engine.prepare()
            try engine.start()
            active = true
            message = ""
            UIApplication.shared.isIdleTimerDisabled = true
            readRoute()
        } catch {
            teardown()
            active = false
            message = "No se pudo encender: \(error.localizedDescription)"
        }
    }

    private static func effect(_ subtype: OSType) -> AVAudioUnitEffect {
        AVAudioUnitEffect(audioComponentDescription: AudioComponentDescription(
            componentType: kAudioUnitType_Effect,
            componentSubType: subtype,
            componentManufacturer: kAudioUnitManufacturer_Apple,
            componentFlags: 0, componentFlagsMask: 0))
    }

    private func apply() {
        if let eq = eq {
            func band(_ i: Int, _ type: AVAudioUnitEQFilterType, _ hz: Float, _ db: Float, _ width: Float) {
                let b = eq.bands[i]
                b.filterType = type; b.frequency = hz; b.gain = db; b.bandwidth = width; b.bypass = false
            }
            band(0, .highPass, 110, 0, 1)
            band(1, .parametric, 280, clear ? -4 : 0, 1.4)
            band(2, .parametric, 3200, clear ? 4 : 0, 1.6)
            band(3, .highShelf, 7500, clear ? 3 : 0, 1)
            eq.globalGain = Float(min(24, max(-24, volume)))
        }
        if let unit = dynamics?.audioUnit {
            // 0 umbral · 1 margen · 2 expansión · 3 umbral de corte · 4 ataque · 5 caída · 6 ganancia
            let gate = Float(-70 + cut * 0.45) // 0 → −70 dB (no corta) · 100 → −25 dB
            let values: [(AudioUnitParameterID, Float)] = [
                (0, -18), (1, 6), (2, cut < 1 ? 1 : 6), (3, gate), (4, 0.003), (5, 0.12), (6, 0),
            ]
            for (id, value) in values { AudioUnitSetParameter(unit, id, kAudioUnitScope_Global, 0, value, 0) }
        }
        if let unit = limiter?.audioUnit {
            AudioUnitSetParameter(unit, 0, kAudioUnitScope_Global, 0, 0.002, 0)
            AudioUnitSetParameter(unit, 1, kAudioUnitScope_Global, 0, 0.03, 0)
            AudioUnitSetParameter(unit, 2, kAudioUnitScope_Global, 0, 0, 0)
        }
    }

    private func restart() {
        guard !restarting else { return }
        restarting = true
        teardown()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
            self.restarting = false
            if self.active { self.start() }
        }
    }

    private func teardown() {
        limiter?.removeTap(onBus: 0)
        engine?.stop()
        engine = nil; eq = nil; dynamics = nil; limiter = nil
        level = 0
    }

    func stop() {
        active = false
        teardown()
        // Al soltar la sesión, la música de otras apps recupera su volumen.
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        UIApplication.shared.isIdleTimerDisabled = false
        readRoute()
    }

    private func readRoute() {
        input = session.currentRoute.inputs.first?.portName ?? "—"
        output = session.currentRoute.outputs.first?.portName ?? "—"
    }

    var speakerIsExternal: Bool {
        let inside: [AVAudioSession.Port] = [.builtInReceiver, .builtInSpeaker]
        guard let port = session.currentRoute.outputs.first?.portType else { return false }
        return !inside.contains(port)
    }
}

struct ContentView: View {
    @EnvironmentObject var mic: Mic
    @State private var tab = 0

    var body: some View {
        VStack(spacing: 0) {
            Picker("", selection: $tab) {
                Text("Micrófono").tag(0)
                Text("YouTube").tag(1)
            }
            .pickerStyle(.segmented)
            .padding(.horizontal)
            .padding(.vertical, 8)

            // Las dos vistas siguen vivas: el video no se corta al cambiar.
            ZStack {
                YouTubeView().opacity(tab == 1 ? 1 : 0).allowsHitTesting(tab == 1)
                if tab == 0 { controls.background(Color(red: 0.03, green: 0.04, blue: 0.09)) }
            }
            if tab == 1 { miniBar }
        }
        .background(Color(red: 0.03, green: 0.04, blue: 0.09).ignoresSafeArea())
    }

    private var miniBar: some View {
        HStack(spacing: 12) {
            Button(action: mic.toggle) {
                Image(systemName: mic.active ? "stop.fill" : "mic.fill")
                    .frame(width: 48, height: 48)
                    .background(mic.active ? Color.pink : Color.cyan)
                    .foregroundColor(.black)
                    .clipShape(Circle())
            }
            .accessibilityLabel(mic.active ? "Apagar micrófono" : "Encender micrófono")
            VStack(alignment: .leading, spacing: 2) {
                Text("Mi voz: \(Int(mic.volume)) dB").font(.footnote)
                Slider(value: $mic.volume, in: -12...24, step: 1)
            }
        }
        .padding(.horizontal)
        .padding(.vertical, 8)
    }

    private var controls: some View {
        ScrollView {
            VStack(spacing: 20) {
                Button(action: mic.toggle) {
                    Image(systemName: mic.active ? "stop.fill" : "mic.fill")
                        .font(.system(size: 56))
                        .foregroundColor(.white)
                        .frame(width: 160, height: 160)
                        .background(mic.active ? Color.pink : Color.blue)
                        .clipShape(Circle())
                }
                .accessibilityLabel(mic.active ? "Apagar micrófono" : "Encender micrófono")
                .padding(.top, 16)

                Text(mic.active ? "Estás en vivo" : "Toca para cantar").font(.title2).bold()
                ProgressView(value: mic.level).tint(.cyan)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Micrófono: \(mic.input)")
                    Text("Suena en: \(mic.output)")
                    if mic.active && !mic.speakerIsExternal {
                        Text("Conecta el parlante en Ajustes → Bluetooth.").foregroundColor(.yellow)
                    }
                    if !mic.message.isEmpty { Text(mic.message).foregroundColor(.yellow) }
                }
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading) {
                    Text("Volumen de mi voz: \(Int(mic.volume)) dB")
                    Slider(value: $mic.volume, in: -12...24, step: 1)
                }
                VStack(alignment: .leading) {
                    Text("Corte de eco: \(Int(mic.cut)) %")
                    Slider(value: $mic.cut, in: 0...100, step: 5)
                    Text("Súbelo si vuelve el eco. Bájalo si se corta tu voz.")
                        .font(.caption).foregroundColor(.secondary)
                }
                Toggle("Bajar la música mientras canto", isOn: $mic.lowerMusic)
                Toggle("Voz más clara", isOn: $mic.clear)
            }
            .padding(20)
        }
    }
}

struct YouTubeView: UIViewRepresentable {
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        let view = WKWebView(frame: .zero, configuration: config)
        view.allowsBackForwardNavigationGestures = true
        if let url = URL(string: "https://m.youtube.com/results?search_query=karaoke") {
            view.load(URLRequest(url: url))
        }
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {}
}

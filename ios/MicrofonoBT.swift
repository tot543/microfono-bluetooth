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

// Entrada y salida de audio directas (RemoteIO), en bloques de 128 para el anti-eco.
final class AudioIO {
    let dsp: AntiEcho
    private var unit: AudioUnit?
    private let maxFrames = 4096
    private let captured: UnsafeMutablePointer<Float>
    private let inBlock = UnsafeMutablePointer<Float>.allocate(capacity: 128)
    private let outBlock = UnsafeMutablePointer<Float>.allocate(capacity: 128)
    private var at = 0

    init(sampleRate: Double) throws {
        dsp = AntiEcho(sampleRate: sampleRate)
        captured = .allocate(capacity: maxFrames)
        captured.initialize(repeating: 0, count: maxFrames)
        inBlock.initialize(repeating: 0, count: 128)
        outBlock.initialize(repeating: 0, count: 128)

        var desc = AudioComponentDescription(
            componentType: kAudioUnitType_Output, componentSubType: kAudioUnitSubType_RemoteIO,
            componentManufacturer: kAudioUnitManufacturer_Apple, componentFlags: 0, componentFlagsMask: 0)
        guard let component = AudioComponentFindNext(nil, &desc) else { throw AudioIO.failure(-1) }
        try AudioIO.check(AudioComponentInstanceNew(component, &unit))
        guard let unit = unit else { throw AudioIO.failure(-2) }

        var on: UInt32 = 1
        let small = UInt32(MemoryLayout<UInt32>.size)
        try AudioIO.check(AudioUnitSetProperty(unit, kAudioOutputUnitProperty_EnableIO, kAudioUnitScope_Input, 1, &on, small))
        var format = AudioStreamBasicDescription(
            mSampleRate: sampleRate, mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved,
            mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4,
            mChannelsPerFrame: 1, mBitsPerChannel: 32, mReserved: 0)
        let size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        try AudioIO.check(AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Output, 1, &format, size))
        try AudioIO.check(AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, kAudioUnitScope_Input, 0, &format, size))
        var most = UInt32(maxFrames)
        try AudioIO.check(AudioUnitSetProperty(unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &most, small))

        var callback = AURenderCallbackStruct(inputProc: { ref, flags, time, _, frames, data in
            Unmanaged<AudioIO>.fromOpaque(ref).takeUnretainedValue().render(flags, time, frames, data)
        }, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
        try AudioIO.check(AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0,
                                               &callback, UInt32(MemoryLayout<AURenderCallbackStruct>.size)))
        try AudioIO.check(AudioUnitInitialize(unit))
        try AudioIO.check(AudioOutputUnitStart(unit))
    }

    private func render(_ flags: UnsafeMutablePointer<AudioUnitRenderActionFlags>, _ time: UnsafePointer<AudioTimeStamp>,
                        _ frames: UInt32, _ data: UnsafeMutablePointer<AudioBufferList>?) -> OSStatus {
        guard let unit = unit, let data = data, let raw = data.pointee.mBuffers.mData, Int(frames) <= maxFrames else { return noErr }
        let out = raw.assumingMemoryBound(to: Float.self)
        let count = Int(frames)
        var list = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
            mNumberChannels: 1, mDataByteSize: frames * 4, mData: UnsafeMutableRawPointer(captured)))
        let status = AudioUnitRender(unit, flags, time, 1, frames, &list)
        if status != noErr { for i in 0..<count { captured[i] = 0 } }
        for i in 0..<count {
            inBlock[at] = captured[i]
            out[i] = outBlock[at]
            at += 1
            if at == 128 { at = 0; dsp.process(inBlock, outBlock) }
        }
        return noErr
    }

    func stop() {
        guard let unit = unit else { return }
        AudioOutputUnitStop(unit)
        AudioUnitUninitialize(unit)
        AudioComponentInstanceDispose(unit)
        self.unit = nil
    }

    deinit {
        stop()
        captured.deallocate(); inBlock.deallocate(); outBlock.deallocate()
    }

    private static func failure(_ code: OSStatus) -> NSError {
        NSError(domain: "audio", code: Int(code), userInfo: [NSLocalizedDescriptionKey: "error de audio \(code)"])
    }
    private static func check(_ status: OSStatus) throws { if status != noErr { throw failure(status) } }
}

final class Mic: ObservableObject {
    @Published var active = false
    @Published var level: Float = 0
    @Published var input = "—"
    @Published var output = "—"
    @Published var message = ""

    // Ajustes (se guardan)
    @Published var volume: Double {
        didSet { save("volume2", volume); apply(); io?.dsp.userChangedGain() }
    }
    @Published var calibrating = false
    @Published var reduction = 0
    @Published var clear: Bool { didSet { UserDefaults.standard.set(clear, forKey: "clear"); apply() } }
    @Published var lowerMusic: Bool {
        didSet {
            UserDefaults.standard.set(lowerMusic, forKey: "lowerMusic")
            if active { restart() }
        }
    }

    private var io: AudioIO?
    private var timer: Timer?
    private let session = AVAudioSession.sharedInstance()
    private var restarting = false

    init() {
        let d = UserDefaults.standard
        volume = d.object(forKey: "volume2") as? Double ?? 0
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
        center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { [weak self] _ in
            if self?.active == true { self?.restart() }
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
            var options: AVAudioSession.CategoryOptions = [.allowBluetoothA2DP, .allowAirPlay, .mixWithOthers, .defaultToSpeaker]
            if lowerMusic { options.insert(.duckOthers) }
            try session.setCategory(.playAndRecord, mode: .default, options: options)
            try? session.setPreferredSampleRate(48000)
            try? session.setPreferredIOBufferDuration(0.005)
            try session.setActive(true)
            if let phone = session.availableInputs?.first(where: { $0.portType == .builtInMic }) {
                try? session.setPreferredInput(phone)
            }

            io = try AudioIO(sampleRate: session.sampleRate)
            apply()
            active = true
            message = ""
            calibrating = true
            timer?.invalidate()
            timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
                guard let self = self, let dsp = self.io?.dsp else { return }
                self.level = max(0, min(1, (20 * log10(dsp.level + 1e-6) + 55) / 50))
                if self.calibrating != dsp.calibrating { self.calibrating = dsp.calibrating }
                if self.reduction != Int(dsp.reduction) { self.reduction = Int(dsp.reduction) }
            }
            UIApplication.shared.isIdleTimerDisabled = true
            readRoute()
        } catch {
            teardown()
            active = false
            message = "No se pudo encender: \(error.localizedDescription)"
        }
    }

    private func apply() {
        io?.dsp.gain = powf(10, Float(volume) / 20)
        io?.dsp.clear = clear
    }

    func recalibrate() { if active { restart() } }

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
        timer?.invalidate(); timer = nil
        io?.stop()
        io = nil
        calibrating = false
        reduction = 0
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

                Text(!mic.active ? "Toca para cantar" : mic.calibrating ? "Calibrando… no hables" : "¡A cantar!")
                    .font(.title2).bold()
                if mic.calibrating {
                    Text("Con la música en pausa. Oirás un «shhh» de 2 segundos.").font(.footnote)
                }
                ProgressView(value: mic.level).tint(.cyan)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Micrófono: \(mic.input)")
                    Text("Suena en: \(mic.output)")
                    if mic.active && !mic.speakerIsExternal {
                        Text("Conecta el parlante en Ajustes → Bluetooth.").foregroundColor(.yellow)
                    }
                    if mic.reduction > 0 {
                        Text("Se acoplaba: bajé tu voz \(mic.reduction) dB. Aleja el celular del parlante.").foregroundColor(.yellow)
                    }
                    if !mic.message.isEmpty { Text(mic.message).foregroundColor(.yellow) }
                }
                .font(.footnote)
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading) {
                    Text("Volumen de mi voz: \(Int(mic.volume)) dB")
                    Slider(value: $mic.volume, in: -12...24, step: 1)
                }
                Button("Calibrar otra vez", action: mic.recalibrate)
                    .buttonStyle(.bordered)
                    .disabled(!mic.active || mic.calibrating)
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

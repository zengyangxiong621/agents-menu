// 原生刘海灵动岛 helper（AppKit）。
// 用 window level 高于系统菜单栏的透明 NSWindow，在刘海区绘制药丸 —— 这是纯 Electron 做不到的。
// 与 Electron 通过 stdio 通信：
//   stdin  ← JSON 行 {"left":"⚠ 1","right":"● 2  $44"}  更新左右文本
//   stdout → 事件行: hover:1 / hover:0 / click
import AppKit

final class IslandView: NSView {
    var leftText = ""
    var rightText = ""
    private var tracking: NSTrackingArea?

    override var isFlipped: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        super.draw(dirtyRect)
        let r = bounds
        let radius = min(r.height / 2, 16)
        // 黑色药丸（底部圆角，顶部贴屏幕顶）
        let path = NSBezierPath(roundedRect: r, xRadius: radius, yRadius: radius)
        NSColor.black.setFill()
        path.fill()

        let attrs: [NSAttributedString.Key: Any] = [
            .foregroundColor: NSColor.white,
            .font: NSFont.systemFont(ofSize: 13, weight: .semibold),
        ]
        let left = NSAttributedString(string: leftText, attributes: attrs)
        let right = NSAttributedString(string: rightText, attributes: attrs)
        left.draw(at: NSPoint(x: 22, y: (r.height - left.size().height) / 2))
        right.draw(at: NSPoint(x: r.width - right.size().width - 22, y: (r.height - right.size().height) / 2))
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let t = NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways], owner: self, userInfo: nil)
        addTrackingArea(t)
        tracking = t
    }

    override func mouseEntered(with event: NSEvent) { emit("hover:1") }
    override func mouseExited(with event: NSEvent) { emit("hover:0") }
    override func mouseDown(with event: NSEvent) { emit("click") }

    private func emit(_ s: String) {
        if let d = (s + "\n").data(using: .utf8) {
            FileHandle.standardOutput.write(d)
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    var view: IslandView!

    func applicationDidFinishLaunching(_ note: Notification) {
        NSApp.setActivationPolicy(.accessory) // 不占 Dock

        guard let screen = NSScreen.main else { NSApp.terminate(nil); return }
        let sf = screen.frame
        let w: CGFloat = 460
        let h: CGFloat = 32
        let x = sf.midX - w / 2
        let y = sf.maxY - h // NSScreen 坐标 y 从底部起，顶部 = maxY - h

        window = NSWindow(
            contentRect: NSRect(x: x, y: y, width: w, height: h),
            styleMask: .borderless, backing: .buffered, defer: false
        )
        window.isOpaque = false
        window.backgroundColor = .clear
        window.hasShadow = false
        // 关键：window level 高于菜单栏 → 能盖在菜单栏/刘海那一行
        window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.statusWindow)) + 1)
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        window.ignoresMouseEvents = false

        view = IslandView(frame: NSRect(x: 0, y: 0, width: w, height: h))
        window.contentView = view
        window.orderFrontRegardless()

        startStdinReader()
    }

    private func startStdinReader() {
        DispatchQueue.global(qos: .utility).async {
            while let line = readLine(strippingNewline: true) {
                guard let data = line.data(using: .utf8),
                      let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
                else { continue }
                DispatchQueue.main.async {
                    if let l = obj["left"] as? String { self.view.leftText = l }
                    if let r = obj["right"] as? String { self.view.rightText = r }
                    self.view.needsDisplay = true
                }
            }
            // stdin 关闭（Electron 退出）→ 自己也退出
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()

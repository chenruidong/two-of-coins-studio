import AppKit

guard CommandLine.arguments.count >= 2 && CommandLine.arguments.count <= 3 else {
    fatalError("Usage: create-icon <output.iconset> [source-image]")
}
let destination = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)

let sourcePath: String = {
    if CommandLine.arguments.count == 3 { return CommandLine.arguments[2] }
    return URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        .appendingPathComponent("packaging/AppIconSource.jpg").path
}()

guard let sourceImage = NSImage(contentsOfFile: sourcePath) else {
    fatalError("Could not load source icon artwork at \(sourcePath)")
}

func render(pixels: Int, filename: String) throws {
    let bitmap = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: pixels,
        pixelsHigh: pixels,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    let cg = context.cgContext
    cg.scaleBy(x: CGFloat(pixels) / 1024.0, y: CGFloat(pixels) / 1024.0)
    context.imageInterpolation = .high

    // Standard macOS Dock squircle framing (~888x888 on 1024 canvas with subtle shadow).
    let iconRect = NSRect(x: 68, y: 74, width: 888, height: 888)
    let cornerRadius: CGFloat = 198
    let iconPath = NSBezierPath(roundedRect: iconRect, xRadius: cornerRadius, yRadius: cornerRadius)

    cg.saveGState()
    let shadow = NSShadow()
    shadow.shadowColor = NSColor(calibratedWhite: 0.0, alpha: 0.36)
    shadow.shadowOffset = NSSize(width: 0, height: -18)
    shadow.shadowBlurRadius = 28
    shadow.set()
    NSColor.black.setFill()
    iconPath.fill()
    cg.restoreGState()

    cg.saveGState()
    iconPath.addClip()
    NSColor.black.setFill()
    NSBezierPath.fill(iconRect)
    sourceImage.draw(
        in: iconRect,
        from: NSRect(origin: .zero, size: sourceImage.size),
        operation: .sourceOver,
        fraction: 1.0
    )
    cg.restoreGState()

    // Subtle crisp border so the dark artwork separates cleanly on dark Docks.
    NSColor(calibratedWhite: 1.0, alpha: 0.14).setStroke()
    iconPath.lineWidth = 4
    iconPath.stroke()

    NSGraphicsContext.restoreGraphicsState()
    let png = bitmap.representation(using: .png, properties: [:])!
    try png.write(to: destination.appendingPathComponent(filename))
}

for points in [16, 32, 128, 256, 512] {
    try render(pixels: points, filename: "icon_\(points)x\(points).png")
    try render(pixels: points * 2, filename: "icon_\(points)x\(points)@2x.png")
}

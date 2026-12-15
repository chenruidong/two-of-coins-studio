import AppKit

// Generate the icon from vector drawing operations; no external image tools or assets.
guard CommandLine.arguments.count == 2 else {
    fatalError("Usage: create-icon <output.iconset>")
}
let destination = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)

func rounded(_ rect: NSRect, _ radius: CGFloat, _ color: NSColor) {
    color.setFill()
    NSBezierPath(roundedRect: rect, xRadius: radius, yRadius: radius).fill()
}

func render(pixels: Int, filename: String) throws {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pixels, pixelsHigh: pixels,
                                 bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                                 isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
    let context = NSGraphicsContext(bitmapImageRep: bitmap)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = context
    context.cgContext.scaleBy(x: CGFloat(pixels) / 1024, y: CGFloat(pixels) / 1024)
    context.imageInterpolation = .high

    let ink = NSColor(calibratedRed: 0.14, green: 0.22, blue: 0.19, alpha: 1)
    let orange = NSColor(calibratedRed: 0.98, green: 0.39, blue: 0.18, alpha: 1)
    let paper = NSColor(calibratedRed: 0.96, green: 0.98, blue: 0.94, alpha: 1)
    rounded(NSRect(x: 56, y: 48, width: 912, height: 912), 206,
            NSColor(calibratedRed: 0.70, green: 0.76, blue: 0.68, alpha: 0.40))
    rounded(NSRect(x: 56, y: 64, width: 912, height: 912), 206, paper)
    rounded(NSRect(x: 116, y: 124, width: 792, height: 792), 162,
            NSColor(calibratedRed: 0.89, green: 0.94, blue: 0.87, alpha: 1))

    // A speech bubble and timeline waveform are the two editing surfaces.
    rounded(NSRect(x: 206, y: 260, width: 612, height: 512), 112, ink)
    let tail = NSBezierPath()
    tail.move(to: NSPoint(x: 286, y: 296))
    tail.line(to: NSPoint(x: 276, y: 190))
    tail.line(to: NSPoint(x: 420, y: 284))
    tail.close()
    ink.setFill()
    tail.fill()
    let heights: [CGFloat] = [92, 166, 272, 364, 234, 138, 72]
    for (index, height) in heights.enumerated() {
        let x = CGFloat(281 + index * 69)
        rounded(NSRect(x: x, y: 516 - height / 2, width: 34, height: height), 17,
                index == 3 ? orange : paper)
    }

    NSGraphicsContext.restoreGraphicsState()
    let png = bitmap.representation(using: .png, properties: [:])!
    try png.write(to: destination.appendingPathComponent(filename))
}

for points in [16, 32, 128, 256, 512] {
    try render(pixels: points, filename: "icon_\(points)x\(points).png")
    try render(pixels: points * 2, filename: "icon_\(points)x\(points)@2x.png")
}

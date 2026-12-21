// Render only the extracted app's file icon, before the app can set a Dock icon.
#import <AppKit/AppKit.h>

static NSBitmapImageRep *render(NSImage *image, NSInteger size) {
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc]
        initWithBitmapDataPlanes:NULL pixelsWide:size pixelsHigh:size bitsPerSample:8
        samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
        bytesPerRow:size * 4 bitsPerPixel:32];
    [NSGraphicsContext saveGraphicsState];
    [NSGraphicsContext setCurrentContext:[NSGraphicsContext graphicsContextWithBitmapImageRep:bitmap]];
    [image drawInRect:NSMakeRect(0, 0, size, size) fromRect:NSZeroRect
            operation:NSCompositingOperationCopy fraction:1];
    [NSGraphicsContext restoreGraphicsState];
    return bitmap;
}

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 3) return 1;
        [NSApplication sharedApplication];
        NSImage *icon = [[NSWorkspace sharedWorkspace] iconForFile:@(argv[1])];
        NSImage *art = [[NSImage alloc] initWithContentsOfFile:@(argv[2])];
        if (!icon.isValid || !art.isValid) return 2;
        for (NSInteger size = 16; size <= 512; size *= 2) {
            NSBitmapImageRep *actual = render(icon, size);
            NSBitmapImageRep *expected = render(art, size);
            if (!actual.bitmapData || !expected.bitmapData) return 3;
            // Allow native interpolation and color management, reject a generic or corrupt icon.
            NSUInteger delta = 0;
            for (NSInteger i = 0; i < size * size * 4; ++i)
                delta += abs(actual.bitmapData[i] - expected.bitmapData[i]);
            if (delta > 20 * size * size * 4) return (int)size / 16 + 3;
            if (size <= 128) {
                NSData *png = [actual representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
                printf("%ld %s\n", (long)size, [png base64EncodedStringWithOptions:0].UTF8String);
            }
        }
    }
    return 0;
}

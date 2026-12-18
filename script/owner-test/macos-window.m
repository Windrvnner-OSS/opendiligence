// Native probe for the test runner only. Never collect window titles or pixels.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdio.h>

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        if (argc != 2) return 2;
        NSString *path = [[NSString stringWithUTF8String:argv[1]] stringByResolvingSymlinksInPath];
        pid_t pid = 0;
        for (NSRunningApplication *app in
             [NSRunningApplication runningApplicationsWithBundleIdentifier:@"app.opendiligence.desktop"]) {
            if ([app.bundleURL.path.stringByResolvingSymlinksInPath isEqualToString:path]) {
                pid = app.processIdentifier;
                break;
            }
        }
        // Only the exact installed bundle is eligible. Python checks ownership
        // and the setup dialog's invocation against the app's live process tree.
        printf("%d\n", pid);
        if (!pid) return 0;

        CGWindowListOption options = kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements;
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(options, kCGNullWindowID));
        if (!windows) return 3;
        for (NSDictionary *window in windows) {
            CGRect bounds;
            NSDictionary *rect = window[(__bridge NSString *)kCGWindowBounds];
            if (!rect || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)rect, &bounds)) continue;
            if (CGRectIsEmpty(bounds) || [window[(__bridge NSString *)kCGWindowAlpha] doubleValue] <= 0) continue;
            int owner = [window[(__bridge NSString *)kCGWindowOwnerPID] intValue];
            if (owner > 0) printf("%d\n", owner);
        }
    }
    return 0;
}

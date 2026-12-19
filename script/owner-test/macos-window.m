// Native probe for the test runner only. Never collect window titles or pixels.
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#include <stdio.h>

int main(void) {
    @autoreleasepool {
        CGWindowListOption options = kCGWindowListOptionOnScreenOnly | kCGWindowListExcludeDesktopElements;
        NSArray *windows = CFBridgingRelease(CGWindowListCopyWindowInfo(options, kCGNullWindowID));
        if (!windows) return 3;
        for (NSDictionary *window in windows) {
            CGRect bounds;
            NSDictionary *rect = window[(__bridge NSString *)kCGWindowBounds];
            if (!rect || !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)rect, &bounds)) continue;
            NSNumber *alpha = window[(__bridge NSString *)kCGWindowAlpha];
            if (CGRectIsEmpty(bounds) || (alpha && alpha.doubleValue <= 0)) continue;
            int owner = [window[(__bridge NSString *)kCGWindowOwnerPID] intValue];
            if (owner > 0) printf("%d\n", owner);
        }
    }
    return 0;
}

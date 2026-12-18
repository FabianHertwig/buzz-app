// Validate both the packaged code and the suspended process. No request bytes
// or inherited handles are available to a substituted executable.
#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <spawn.h>
#include <sys/wait.h>

static NSDictionary *signingInfo(SecStaticCodeRef code) {
    CFDictionaryRef info = NULL;
    if (SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info)) return nil;
    return CFBridgingRelease(info);
}

static BOOL hardened(NSDictionary *info) {
    return ([info[(__bridge id)kSecCodeInfoFlags] unsignedIntValue] & kSecCodeSignatureRuntime) != 0;
}

static NSData *validate(NSURL *app, SecRequirementRef requirement) {
    SecStaticCodeRef code = NULL;
    if (SecStaticCodeCreateWithPath((__bridge CFURLRef)app, 0, &code)) return nil;
    OSStatus status = SecStaticCodeCheckValidity(code,
        kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSNoNetworkAccess,
        requirement);
    NSDictionary *info = status ? nil : signingInfo(code);
    CFRelease(code);
    NSDictionary *rights = info[(__bridge id)kSecCodeInfoEntitlementsDict];
    if (!hardened(info) || ![rights isEqual:@{@"com.apple.security.app-sandbox": @YES}])
        return nil;
    return info[(__bridge id)kSecCodeInfoUnique];
}

static BOOL matches(pid_t pid, SecRequirementRef requirement, NSData *expected) {
    SecCodeRef code = NULL;
    NSDictionary *attributes = @{(__bridge id)kSecGuestAttributePid: @(pid)};
    if (SecCodeCopyGuestWithAttributes(NULL, (__bridge CFDictionaryRef)attributes, 0, &code))
        return NO;
    BOOL valid = !SecCodeCheckValidity(code, 0, requirement) &&
        [expected isEqual:signingInfo(code)[(__bridge id)kSecCodeInfoUnique]];
    CFRelease(code);
    return valid;
}

static pid_t launch(NSURL *app, int fd, SecRequirementRef requirement) {
    NSData *hash = validate(app, requirement);
    if (!hash || fd < 3) return -1;
    NSURL *binary = [app URLByAppendingPathComponent:@"Contents/MacOS/IsolatedJS"];
    if (![binary.path isEqual:binary.URLByResolvingSymlinksInPath.path]) return -1;
    posix_spawnattr_t attr;
    posix_spawn_file_actions_t actions;
    if (posix_spawnattr_init(&attr)) return -1;
    if (posix_spawn_file_actions_init(&actions)) {
        posix_spawnattr_destroy(&attr);
        return -1;
    }
    char *argv[] = {"IsolatedJS", NULL};
    char *env[] = {NULL};
    sigset_t empty, all;
    sigemptyset(&empty);
    sigfillset(&all);
    pid_t pid = -1;
    int cwd;
#if __MAC_OS_X_VERSION_MIN_REQUIRED >= 260000
    cwd = posix_spawn_file_actions_addchdir(&actions, "/");
#else
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 260000
    if (@available(macOS 26.0, *)) cwd = posix_spawn_file_actions_addchdir(&actions, "/");
    else
#endif
        cwd = posix_spawn_file_actions_addchdir_np(&actions, "/");
#endif
    int error = cwd || posix_spawnattr_setflags(&attr, POSIX_SPAWN_CLOEXEC_DEFAULT |
            POSIX_SPAWN_START_SUSPENDED | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF) ||
        posix_spawnattr_setsigmask(&attr, &empty) ||
        posix_spawnattr_setsigdefault(&attr, &all) ||
        posix_spawn_file_actions_adddup2(&actions, fd, STDIN_FILENO) ||
        posix_spawn_file_actions_adddup2(&actions, fd, STDOUT_FILENO) ||
        posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0) ||
        posix_spawn(&pid, binary.fileSystemRepresentation, &actions, &attr, argv, env);
    posix_spawn_file_actions_destroy(&actions);
    posix_spawnattr_destroy(&attr);
    if (error) return -1;
    if (matches(pid, requirement, hash) && !kill(pid, SIGCONT)) return pid;
    kill(pid, SIGKILL);
    while (waitpid(pid, NULL, 0) == -1 && errno == EINTR) {}
    return -1;
}

pid_t buzz_launch_isolated(int fd) {
    @autoreleasepool {
        NSURL *app = NSBundle.mainBundle.bundleURL;
        if (![app.pathExtension isEqual:@"app"]) return -1;
        NSString *developer = @"anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";
        SecCodeRef host = NULL;
        if (SecCodeCopySelf(0, &host)) return -1;
        SecRequirementRef req = NULL;
        NSDictionary *info = signingInfo(host);
        NSString *team = info[(__bridge id)kSecCodeInfoTeamIdentifier];
        BOOL valid = hardened(info) && team.length == 10 &&
            [team rangeOfCharacterFromSet:[NSCharacterSet characterSetWithCharactersInString:
                @"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"].invertedSet].location == NSNotFound &&
            !SecRequirementCreateWithString((__bridge CFStringRef)developer, 0, &req) &&
            !SecCodeCheckValidity(host, 0, req);
        CFRelease(host);
        if (req) CFRelease(req);
        if (!valid) return -1;
        NSString *policy = [developer stringByAppendingFormat:
            @" and certificate leaf[subject.OU] = \"%@\" and identifier \"xyz.block.buzz.desktop.isolated-js\"", team];
        if (SecRequirementCreateWithString((__bridge CFStringRef)policy, 0, &req)) return -1;
        pid_t pid = launch([app URLByAppendingPathComponent:@"Contents/Helpers/IsolatedJS.app"], fd, req);
        CFRelease(req);
        return pid;
    }
}

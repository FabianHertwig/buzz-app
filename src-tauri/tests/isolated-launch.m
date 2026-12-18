// Built only by scripts/test-isolated-js.sh. Exercise the same static and
// live checks against a local test identity, never accepted by the host.
#include "../src/isolated/launch.m"
#include <sys/socket.h>

int main(void) {
    @autoreleasepool {
        int pair[2];
        if (socketpair(AF_UNIX, SOCK_STREAM, 0, pair) || buzz_launch_isolated(pair[1]) != -1)
            return 1;
        SecRequirementRef req = NULL;
        if (SecRequirementCreateWithString(CFSTR("identifier \"org.example.buzz.isolated-js-tests\""), 0, &req))
            return 1;
        NSURL *app = [NSBundle.mainBundle.bundleURL URLByAppendingPathComponent:@"Contents/Helpers/IsolatedJS.app"];
        pid_t pid = launch(app, pair[1], req);
        CFRelease(req);
        if (pid <= 0) return 2;
        close(pair[1]);
        char c;
        BOOL ready = read(pair[0], &c, 1) == 1 && c == 'R';
        close(pair[0]);
        int status;
        return ready && waitpid(pid, &status, 0) == pid && WIFEXITED(status) && WEXITSTATUS(status) == 1 ? 0 : 1;
    }
}

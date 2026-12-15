"""Wait for a quiet window before systemd signals the staging API on restart."""

import subprocess
import time


def has_connections():
    # Nginx uses a separate loopback connection per request to staging.
    # Match the server end only, never the shared API or outgoing DB traffic.
    return bool(subprocess.check_output(
        ["/usr/bin/ss", "-Hnt", "state", "established", "sport = :4018"],
        timeout=3,
    ).strip())


def wait_for_idle(busy=has_connections, clock=time.monotonic, sleep=time.sleep):
    start = clock()
    quiet_since = None
    waiting = False
    # Match the proxy's 300s response timeout. Do not block shutdown indefinitely.
    while clock() - start < 300:
        try:
            active = busy()
        except (OSError, subprocess.SubprocessError) as error:
            print(f"Cannot check staging API connections ({error}). Using normal shutdown.", flush=True)
            return False
        if active:
            if not waiting:
                print("Waiting for active staging API requests before shutdown.", flush=True)
                waiting = True
            quiet_since = None
        elif quiet_since is None:
            quiet_since = clock()
        elif clock() - quiet_since >= 5:
            # Allow the browser to load quote details immediately after the POST.
            print(f"Staging API quiet for 5s after {clock() - start:.1f}s.", flush=True)
            return True
        sleep(0.25)
    print("Staging API still busy after 300s. Continuing bounded shutdown.", flush=True)
    return False


if __name__ == "__main__":
    wait_for_idle()

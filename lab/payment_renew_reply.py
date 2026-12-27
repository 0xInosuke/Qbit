"""Exercise a lost receipt at 111 or recheck the synced journal without writing."""
import os
from pathlib import Path
import signal
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from payment_controller import require
from payment_renew import renew


def stop_before_reply():
    os.kill(os.getpid(), signal.SIGSTOP)


if __name__ == '__main__':
    try:
        require(len(sys.argv) == 4 and sys.argv[3] in ('publish', 'recover'))
        online, path, action = sys.argv[1:]
        if action == 'publish':
            renew(online, Path(path), stop_after_sync=stop_before_reply)
        else:
            renew(online, Path(path), recovery_only=True)
    except (KeyError, ValueError, TypeError, OSError, RuntimeError):
        sys.exit('Renewal reply recovery stopped.')

"""Module entrypoint for `python3 -P -s -m localmodels_multimodal`."""

import sys

from .cli import main

if __name__ == "__main__":
    sys.exit(main())

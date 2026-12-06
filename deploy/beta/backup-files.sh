#!/usr/bin/env bash
# Validate Core files against database references, optionally extracting them.
set -euo pipefail
if (( $# < 2 || $# > 4 )) || [[ ! -f $1 || ! -f $2 ]] || \
  { (( $# >= 3 )) && [[ $3 != --filter-extras && ! -d $3 ]]; } || \
  { (( $# == 4 )) && [[ $4 != --filter-extras ]]; }; then
  echo 'usage: backup-files.sh <files.tsv> <files.tar.gz> [destination|--filter-extras] [--filter-extras]' >&2
  exit 2
fi
python3 - "$@" <<'PY'
import pathlib
import sys
import tarfile

manifest, archive_path, *options = sys.argv[1:]
destination = next((item for item in options if item != "--filter-extras"), None)
filter_extras = "--filter-extras" in options


def safe_relative_path(name):
    path = pathlib.PurePosixPath(name)
    return bool(path.parts) and not path.is_absolute() and ".." not in path.parts and str(path) == name


expected = {}
with open(manifest, encoding="utf-8") as source:
    for line in source:
        key, size = line.rstrip("\n").split("\t")
        if not safe_relative_path(key):
            raise ValueError("Unsafe file key in database")
        if key in expected:
            raise ValueError("Duplicate file key in database")
        expected[key] = int(size)

found = {}
seen = set()
with tarfile.open(archive_path, "r:gz") as archive:
    members = archive.getmembers()
    for member in members:
        name = member.name.removeprefix("./")
        if name in ("", ".") and member.isdir():
            continue
        if member.issym() or member.islnk() or (not member.isfile() and not member.isdir()):
            raise ValueError("Only regular files and directories are allowed")
        if not safe_relative_path(name):
            raise ValueError("Unsafe path in files archive")
        if name in seen:
            raise ValueError("Duplicate entry in files archive")
        seen.add(name)
        if member.isfile():
            found[name] = member.size
    if any(key not in found or found[key] != size for key, size in expected.items()):
        raise ValueError("Core files archive does not match database file references")
    if filter_extras:
        selected = [member for member in members if member.isfile() and member.name.removeprefix("./") in expected]
        import tempfile
        import os

        fd, temporary = tempfile.mkstemp(prefix=".files-filter-", dir=str(pathlib.Path(archive_path).parent))
        os.close(fd)
        try:
            with tarfile.open(temporary, "w:gz") as output:
                for member in selected:
                    stream = archive.extractfile(member)
                    if stream is None:
                        raise ValueError("Could not read referenced Core file")
                    output.addfile(member, stream)
            os.replace(temporary, archive_path)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
    if destination:
        archive.extractall(path=destination, members=members, filter="data")
PY

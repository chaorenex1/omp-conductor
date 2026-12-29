#!/bin/sh
set -eu
cd "$(dirname "$0")"
case "$(uname -s)" in
  Linux)
    if ! pkg-config --exists 'fuse3 >= 3.10' libcrypto sqlite3; then
      echo 'Install a C++17 compiler, pkg-config, libfuse3-dev, libssl-dev and libsqlite3-dev before building.' >&2
      exit 1
    fi
    cflags=$(pkg-config --cflags fuse3 libcrypto sqlite3)
    libs=$(pkg-config --libs fuse3 libcrypto sqlite3)
    ;;
  Darwin)
    export PKG_CONFIG_PATH="/usr/local/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
    if pkg-config --exists fuse 2>/dev/null; then
      cflags=$(pkg-config --cflags fuse)
      libs=$(pkg-config --libs fuse)
    elif test -f /usr/local/include/fuse/fuse_lowlevel.h; then
      cflags=-I/usr/local/include/fuse
      libs='-L/usr/local/lib -lfuse'
    else
      echo 'Install macFUSE with its development headers and the Xcode command line tools before building.' >&2
      exit 1
    fi
    libs="$libs -framework CoreFoundation -framework CoreServices -lsqlite3"
    ;;
  *) echo 'Shared workspace builds require Linux, macOS, or build.cmd on Windows.' >&2; exit 1 ;;
esac
mkdir -p build
# pkg-config emits separate compiler/linker arguments.
"${CXX:-c++}" -std=c++17 -O2 -Wall -Wextra -pthread -D_FILE_OFFSET_BITS=64 $cflags \
  main.cpp core.cpp fuse.cpp -o build/omp-workspace $libs

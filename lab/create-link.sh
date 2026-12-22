#!/bin/sh
# Generate a fresh pair offline. Copy only A/ to host A and only B/ to host B.
set -eu
umask 077
if [ "$#" -ne 3 ]; then
  echo 'Usage: lab/create-link.sh <new-directory> <private-IPv4-A> <private-IPv4-B>' >&2
  exit 2
fi

private_ip() {
  case "$1" in ''|*[!0-9.]*) return 1 ;; esac
  printf '%s\n' "$1" | awk -F '[.]' '
    NF != 4 { exit 1 }
    {
      for (i = 1; i <= 4; i++)
        if ($i !~ /^(0|[1-9][0-9]?[0-9]?)$/ || $i > 255) exit 1
      if ($1 == 10 || ($1 == 172 && $2 >= 16 && $2 <= 31) || ($1 == 192 && $2 == 168)) exit 0
      exit 1
    }'
}

if ! private_ip "$2" || ! private_ip "$3" || [ "$2" = "$3" ]; then
  echo 'Provide two distinct RFC 1918 private IPv4 addresses.' >&2
  exit 2
fi

# Refuse an existing destination, including symlinks. Do not write to stdout.
case "$1" in /*) dir=$1 ;; *) dir=./$1 ;; esac
mkdir "$dir"
CDPATH='' cd "$dir"
mkdir A B
endpoint() {
  openssl req -new -x509 -nodes -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
    -sha256 -days 7 -subj "/CN=Qbit lab $1" -addext "subjectAltName=IP:$2" \
    -addext 'basicConstraints=critical,CA:FALSE' -addext 'keyUsage=critical,digitalSignature' \
    -addext 'extendedKeyUsage=serverAuth,clientAuth' \
    -keyout "$1/self.key" -out "$1/self.crt"
  printf '{"host":"%s","remote":"%s"}\n' "$2" "$3" > "$1/link.json"
}

endpoint A "$2" "$3"
endpoint B "$3" "$2"
cp A/self.crt B/peer.crt
cp B/self.crt A/peer.crt

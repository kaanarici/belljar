# SPDX-License-Identifier: Apache-2.0
# Carries Ethernet frames between two TAP devices, as Firecracker does between a guest and its host.
# Usage: tap-relay.py <netns> <tap> <netns> <tap>
import fcntl, os, select, struct, sys

TUNSETIFF, IFF_TAP, IFF_NO_PI = 0x400454CA, 0x0002, 0x1000


def attach(netns, tap):
    with open(f"/run/netns/{netns}") as space:
        os.setns(space.fileno(), os.CLONE_NEWNET)
    device = os.open("/dev/net/tun", os.O_RDWR)
    fcntl.ioctl(device, TUNSETIFF, struct.pack("16sH", tap.encode(), IFF_TAP | IFF_NO_PI))
    return device


one, other = attach(*sys.argv[1:3]), attach(*sys.argv[3:5])
print("up", flush=True)
while True:
    for source in select.select([one, other], [], [])[0]:
        os.write(other if source == one else one, os.read(source, 65536))

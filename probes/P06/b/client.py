# Alternative B: handwritten Python client. DESCRIPTORS is checked by check.ts.
VERSION = "1.1"
DESCRIPTORS = {
    "create": ["url"],
    "snapshot": ["session"],
    "act": ["session", "ref", "action"],
    "upload": ["session", "ref", "name", "data_b64"],
    "handoff": ["session", "to", "reason"],
    "watch": ["session", "after", "limit", "wait_ms"],
    "close": ["session"],
}


class Client:
    def __init__(self, rt):
        self.rt = rt

    def create(self, *, url):
        return self.rt.call("create", {"url": url})

    def snapshot(self, *, session):
        return self.rt.call("snapshot", {"session": session})

    def act(self, *, session, ref, action):
        return self.rt.call("act", {"session": session, "ref": ref, "action": action})

    def upload(self, *, session, ref, name, data_b64):
        return self.rt.call("upload", {"session": session, "ref": ref, "name": name, "data_b64": data_b64})

    def handoff(self, *, session, to, reason=None):
        return self.rt.call("handoff", {"session": session, "to": to, "reason": reason})

    def watch(self, *, session, after, limit, wait_ms):
        return self.rt.call("watch", {"session": session, "after": after, "limit": limit, "wait_ms": wait_ms}, stream=True)

    def close(self, *, session):
        return self.rt.call("close", {"session": session})

# GENERATED from catalog.ts (v1.1). Do not edit.
VERSION = "1.1"


class Client:
    def __init__(self, rt):
        self.rt = rt

    def create(self, *, url):
        return self.rt.call("create", {"url": url}, False)

    def snapshot(self, *, session):
        return self.rt.call("snapshot", {"session": session}, False)

    def act(self, *, session, ref, action):
        return self.rt.call("act", {"session": session, "ref": ref, "action": action}, False)

    def upload(self, *, session, ref, name, data_b64):
        return self.rt.call("upload", {"session": session, "ref": ref, "name": name, "data_b64": data_b64}, False)

    def handoff(self, *, session, to, reason=None):
        return self.rt.call("handoff", {"session": session, "to": to, "reason": reason}, False)

    def watch(self, *, session, after, limit, wait_ms):
        return self.rt.call("watch", {"session": session, "after": after, "limit": limit, "wait_ms": wait_ms}, True)

    def close(self, *, session):
        return self.rt.call("close", {"session": session}, False)

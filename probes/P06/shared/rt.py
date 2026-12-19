# Python client runtime shared by both alternatives.
import json
import urllib.error
import urllib.request


class BjError(Exception):
    def __init__(self, code, message, retryable):
        super().__init__(f"{code}: {message}")
        self.code, self.retryable = code, retryable


class Rt:
    def __init__(self, url, token, version):
        self.url, self.token, self.version = url, token, version

    def call(self, op, args, stream=False):
        body = json.dumps({k: v for k, v in args.items() if v is not None}).encode()
        req = urllib.request.Request(f"{self.url}/v1/ops/{op}", data=body, method="POST", headers={
            "authorization": f"Bearer {self.token}", "bj-version": self.version, "content-type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                if not stream:
                    return json.loads(res.read())
                out = []
                for line in res:
                    ev = json.loads(line)
                    if "error" in ev:
                        raise BjError(ev["error"]["code"], ev["error"]["message"], False)
                    out.append(ev)
                return out
        except urllib.error.HTTPError as e:
            err = json.loads(e.read())["error"]
            raise BjError(err["code"], err["message"], err["retryable"]) from None

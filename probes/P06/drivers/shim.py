# Python client shim: stdin {token, op, args} lines -> stdout {ok} | {err}. Calls go through the client's methods.
import importlib.util, json, sys

client_path, rt_path, url = sys.argv[1:4]
def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod
rt, cl = load("rt", rt_path), load("client", client_path)
for line in sys.stdin:
    req = json.loads(line)
    client = cl.Client(rt.Rt(url, req["token"], cl.VERSION))
    try:
        if not hasattr(client, req["op"]):
            raise rt.BjError("unknown_op", f"client has no {req['op']}", False)
        print(json.dumps({"ok": getattr(client, req["op"])(**req["args"])}), flush=True)
    except rt.BjError as e:
        print(json.dumps({"err": {"code": e.code, "retryable": e.retryable, "message": str(e)}}), flush=True)
    except Exception as e:
        print(json.dumps({"err": {"code": "client_error", "retryable": None, "message": repr(e)}}), flush=True)

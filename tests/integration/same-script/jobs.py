# SPDX-License-Identifier: Apache-2.0
# Signing in, staying signed in, and files. ../same-script.test.ts runs this on this machine and against a server.
import os

from belljar import ActionRefusalError, BelljarHttpError, BrowserSession, create_browser

site = os.environ["SITE"]


def sign_in(session: BrowserSession) -> None:
    session.register_secret("pw", os.environ.get("PW"), allowed_origins=[site])
    session.goto(f"{site}/login")
    session.act({"op": "fill", "target": {"name": "User"}, "value": "ada"})
    session.act({"op": "fill", "target": {"name": "Password"}, "secret": "pw"})
    session.act({"op": "click", "target": session.snapshot().find(role="button", name="Sign in")})


with create_browser() as browser:
    with browser.open(allow=[site]) as session:
        sign_in(session)
        print("signed in:", session.snapshot()["title"])
        try:
            session.register_secret("other", os.environ.get("NOT_SET"), allowed_origins=[site])
        except ValueError as error:
            print("not set:", str("other is empty" in str(error)).lower())

    with browser.open(allow=[site], profile=os.environ["ACCOUNT"]) as session:
        print("first time:", str(session.profile.is_new).lower())
        try:
            session.save_profile()
        except BelljarHttpError as error:
            print("too early:", str(error).removesuffix(" (HTTP 409)"))
        sign_in(session)
        session.save_profile()
    with browser.open(allow=[site], profile=os.environ["ACCOUNT"]) as session:
        session.goto(f"{site}/account")
        print("next time:", str(session.profile.is_new).lower(), session.snapshot()["title"])

    with browser.open(allow=[site]) as session:
        session.goto(f"{site}/files")
        try:
            session.act({"op": "upload", "target": "input[type=file]", "files": [os.environ["RESUME"]]})
        except ActionRefusalError as error:
            print("not given:", error.reason)
        resume = session.upload_file(os.environ["RESUME"])
        session.act({"op": "upload", "target": "input[type=file]", "files": [resume.path]})
        print("uploaded:", session.snapshot()["title"])
        for name in ("Get CSV", "Get totals"):
            session.act({"op": "click", "target": {"name": name}})
            file = session.wait_for_download()
            saved = session.download_file(file.suggested_filename, f"{os.environ['OUT']}/{file.suggested_filename}")
            print("downloaded:", file.suggested_filename, saved.bytes)

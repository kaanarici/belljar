// SPDX-License-Identifier: Apache-2.0
// Signing in, staying signed in, and files. ../same-script.test.ts runs this on this machine and against a server.
import { type BrowserSession, createBrowser } from "@belljar/sdk";

const site = process.env.SITE ?? "";
await using browser = createBrowser();

async function signIn(session: BrowserSession) {
  await session.registerSecret("pw", process.env.PW, { allowedOrigins: [site] });
  await session.goto(`${site}/login`);
  await session.act({ op: "fill", target: { name: "User" }, value: "ada" });
  await session.act({ op: "fill", target: { name: "Password" }, secret: "pw" });
  await session.act({ op: "click", target: { role: "button", name: "Sign in" } });
}

{
  await using session = await browser.open({ allow: [site] });
  await signIn(session);
  console.log("signed in:", (await session.snapshot()).title);
  await session
    .registerSecret("other", process.env.NOT_SET, { allowedOrigins: [site] })
    .catch((error: Error) => console.log("not set:", error.message.includes("other is empty")));
}

{
  await using session = await browser.open({ allow: [site], profile: process.env.ACCOUNT });
  console.log("first time:", session.profile?.isNew);
  await session.saveProfile().catch((error: Error) => console.log("too early:", error.message));
  await signIn(session);
  await session.saveProfile();
}
{
  await using session = await browser.open({ allow: [site], profile: process.env.ACCOUNT });
  await session.goto(`${site}/account`);
  console.log("next time:", session.profile?.isNew, (await session.snapshot()).title);
}

{
  await using session = await browser.open({ allow: [site] });
  await session.goto(`${site}/files`);
  await session
    .act({ op: "upload", target: "input[type=file]", files: [process.env.RESUME ?? ""] })
    .catch((error: { reason?: string }) => console.log("not given:", error.reason));
  const resume = await session.uploadFile(process.env.RESUME ?? "");
  await session.act({ op: "upload", target: "input[type=file]", files: [resume.path] });
  console.log("uploaded:", (await session.snapshot()).title);
  for (const name of ["Get CSV", "Get totals"]) {
    await session.act({ op: "click", target: { name } });
    const file = await session.waitForDownload();
    const { bytes } = await session.downloadFile(
      file.suggestedFilename,
      `${process.env.OUT}/${file.suggestedFilename}`,
    );
    console.log("downloaded:", file.suggestedFilename, bytes);
  }
}

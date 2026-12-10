# code_runner_skill
Purpose: Run short JavaScript or Python snippets for computation, math, data processing, and text manipulation. Use this instead of exec_skill when you only need to compute something.
Call name: "code_runner_skill"
Args: { language: "javascript"|"python", code: "console.log(2+2)", timeout?: 10000 }
Rules:
- Use console.log() for JavaScript output, print() for Python output.
- Do not use this for file, network, or system access; use the dedicated skills for those.
- Max 30s timeout, 10KB output limit.
- Code runs as a separate process in the sandbox/ directory.
Security: A text filter refuses the usual ways of reaching files, the network and the system: require() or import of fs, child_process, net, http and https (also under their node: names), process.env, process.exit, process.kill, import os, import subprocess, eval(), exec() and similar. The process is started without Wardyn's environment, so API_TOKEN, COOKIE_SECRET, KEY_PASSPHRASE and provider keys are not visible to it. This is a filter, not an isolation boundary: the process runs as the same operating-system user as Wardyn, and code written to get around the filter could still read files or use the network. Do not run code you do not trust.
Returns: JSON with { status, language, output, truncated?, elapsedMs }

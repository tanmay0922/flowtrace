# Evaluation on real projects

Unit tests only cover patterns someone thought of. This runs flowtrace on open-source projects and checks the answers.
It runs on GitHub every Monday, and you can start it by hand from the Actions tab.

```bash
npm run build
npm run eval                      # every project in projects.json (about 15 minutes)
npm run eval -- plane juice-shop  # only these
npm run eval -- --latest          # their newest commits, to find patterns flowtrace doesn't know yet
npm run eval -- --update          # accept the current numbers as the new baseline
```

For each project it fails when:

- **Counts get worse:** fewer endpoints, calls or matched calls than in `projects.json`, or more problems. Better numbers are only mentioned.
- **A diagram is too big:** any diagram's source is over 50,000 characters, or building them takes over 10 seconds.
- **A reply is too big or too slow:** over about 4,000 tokens, or over 60 seconds, through the real MCP server.
- **A broken route is missed:** it renames routes on purpose, and `verify_change` has to name every call that used them and no others.
- **A harmless edit raises an alarm:** a comment in a handler's file must not be reported.

Projects are pinned to a commit, so a change in the numbers comes from flowtrace. They are only read, never installed or run.
To add one, copy an entry in `projects.json`, set `repo`, `commit`, `frontend` and `backend`, and run it with `--update`.
Read the reported problems before accepting them: they should be real.

# Test Specs: <SESSION_ID>

Target: <project> (<process or URL>) | Test project: <TEST_PROJECT_DIR> | Mode: <xaml|coded>

## <Prefix><Area>_<Behaviour>

- **Kind:** <Regression guard | Bug repro | Flow smoke>
- **Area:** <area as in the entry, e.g. Settings > Profile>
- **Severity:** <severity, bug repros only>
- **Source:** <SESSION_ID>/O-<NNN> — <tier>, <verdict>, review <verdict or —>; oracle <ORACLE> — <reference>
- **Given:**
  - <Application> is open at <Window|Tab> "<Title>"
  - <data precondition>
- **When:**
  1. <Verb> <Role> "<Name>" in <Window|Tab> "<Title>"[: "<value>"]
  2. ...
- **Then:**
  - Verify <Role> "<Name>" in <Window|Tab> "<Title>" <reads "<text>" | appears | is enabled | ...>

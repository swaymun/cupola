# Known differences

`<group>/<scenario>.diff`: a difference between the Rust host's recording and Cupola's TypeScript
host that is accepted, for one scenario. The first line is `Reason: <why it is accepted>`; the rest
is the diff `oracle-replay --target ts` prints for that scenario, exactly.

- A scenario with a file here passes the gate only while it differs in exactly that way. Any other
  difference fails.
- A file whose difference no longer occurs fails the gate: delete it.
- Write one with `clients/t3/cupola/oracle-replay/oracle-replay --target ts --write-known-difference
  <group>/<scenario> --reason "<why>"`.
- Only the lead's oracle units change this folder (`tests/oracle/lead-units.txt`,
  `scripts/check-port-hygiene`): a port unit that meets a difference fixes the port or asks the lead.

None yet: no group is ported.

# Task: IRI-190 (IR-309) — Model from the listener's command line

## Objective

When `/v1/models` gives no model (a 401 behind a token), the agent reads the model locally from the listener's argv. Only the model id leaves the node.

Ticket: [IR-309](https://blastersystems.atlassian.net/browse/IR-309). Design: `tasks/research-engine-provenance.md` §C, ADR-0028.

## Acceptance criteria

- [x] vLLM (`--model`, `vllm serve <model>`, `--served-model-name`), llama.cpp (`-m`, `--alias`) and sglang (`--model-path`, HF cache paths) are covered by fixture tests.
- [x] The interpreter's own `python -m <module>` is never read as a model.
- [x] `--api-key` values never reach the snapshot (asserted on the serialized snapshot).
- [x] Behind the agent's capture proxy, the engine on the loopback engine port is read.
- [ ] A Docker `-p` listener is resolved through the container. **Not done:** the `docker-proxy` argv holds no model, and the Docker socket is not used. Such engines read null, as the acceptance allows.

## Limitations

With a model from the command line, the IRI-188 token loan does not trigger; a 401 engine's metrics stay unread until it is adopted (ADR-0028, Negative).

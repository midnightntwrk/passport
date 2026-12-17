
# Midnight Passport

**Advanced Research and Creativity (ARC)** — Input Output Global

Midnight Passport is the user-facing identity and wallet layer for the Midnight network. The goal: a user scans a QR code and lands on a fully functional account — named, authenticated, ready to transact — without ever seeing a seed phrase, an address, or a gas-token purchase screen.

This repository holds the plan, the research that backs it, the reference material we build from, runnable demos, and early experiments that de-risk the cryptographic foundations.

## What to read first

| If you are… | Read |
|---|---|
| A stakeholder wanting the plan | https://midnightntwrk.github.io/passport |
| Looking for current development status | [`docs/plans/STATUS.md`](docs/plans/STATUS.md) — dated observations, including the 2 November ACC update |
| Reviewing or auditing the account contract | [`contract/README.md`](contract/README.md) — scope, known issues, evidence, and reproduction |
| Comparing post-quantum signatures in Compact | [Verification benchmarks](experiments/pq-signatures/README.md) — circuit sizes, recovery trade-offs and reproducible tests |
| A developer joining the team | [`docs/arc42.md`](docs/arc42.md) — architecture and implementation boundaries |
| Looking for documentation ownership | [`docs/README.md`](docs/README.md) — source map and maintenance rules |
| Reviewing MIPs and MPSs | [`docs/plans/MIPS.md`](docs/plans/MIPS.md) — standards register |
| A partner evaluating the proposal | [`docs/plans/README.md`](docs/plans/README.md) |
| Looking for the design vision | [`docs/secure-onboarding-design.pdf`](docs/secure-onboarding-design.pdf) |

## Repository structure

```
passport/
├── demo/                        Client-facing runnable demos
│   └── mn-passport-foundations/ End-to-end MN Passport foundations demo
├── site/                        Static web artefacts deployed to GitHub Pages
│   ├── index.html               Landing page — what Passport is, status, role routing
│   ├── demo.html                How Passport works, plus the October demo plan
│   ├── standards.html           The MIP register, reviews, and implementer path
│   ├── plan.html                Working surface — promises, canvases, dependencies
│   └── archive/                 Earlier artefacts kept for historical reference
├── docs/
│   ├── README.md                Documentation map and ownership
│   ├── arc42.md                 Architecture reference
│   ├── plans/                   v1.0 promises, components, MIPs
│   ├── PRINCIPLES.md            Inherited secure-onboarding principles
│   ├── KNOWLEDGE_BASE.md        Working knowledge base
│   ├── RESEARCH.md              Accumulated research notes
│   ├── secure-onboarding-design.pdf   Vision document (source)
│   └── reference/               Subtree — reference material from upstream
├── research/                    Background research informing the plan
│   ├── stack.md · architecture.md · features.md · pitfalls.md · summary.md
├── experiments/                 Cryptographic experiments and prototypes
│   ├── account-custody-prototype/ Account-custody prototype and localnet tests
│   ├── pq-signatures/           WOTS+, SLH-DSA and FN-DSA compared with ML-DSA
│   ├── redjubjub-wallet/        Schnorr-in-Compact-circuit validation (TypeScript)
│   ├── redjubjub-wallet-rs/     Schnorr-in-Compact-circuit validation (Rust)
│   └── nearfall-evaluation/     Subtree — Midnight-related evaluation archive
```

## Reference material

`docs/reference/` and `experiments/nearfall-evaluation/` are git subtrees sourced from remote repositories. They are kept in the tree so that context is always at hand, but they are maintained upstream. To update a subtree:

```sh
git subtree pull --prefix=docs/reference https://github.com/LFDT-Nightstream/MVE-Planning.git main --squash
git subtree pull --prefix=experiments/nearfall-evaluation git@github.com:input-output-hk/arc-nearfall-evaluation.git main --squash
```

## Licence

This project is licensed under the Apache License 2.0 — see the [LICENCE](LICENCE) file.

---

Copyright © 2026 Input Output Global, Inc.

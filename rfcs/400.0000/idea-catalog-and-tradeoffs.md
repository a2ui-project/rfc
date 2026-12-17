# Appendix: Idea Catalog & Tradeoffs for Decision Models

This companion appendix accompanies [RFC 400.0000: Composed Decision Format for A2UI v1.0](../400.0000-composed-decision-format.md). It maps the broader 20-idea design space we evaluated before selecting the composed three-tier `DecisionFormat` architecture.

## Why We Mapped the Design Space

Generating A2UI v1.0 surfaces with an autoregressive LLM takes 7 to 14 seconds at the median. It consumes 5,900 to 11,000 prompt tokens on `core_v1_0`. Early decision-model prototypes planned layouts in under 250 ms without output tokens. However, they needed tens of thousands of lines of custom grammar code and still waited on the main LLM in chat mode.

Before committing to one layout grammar, we cataloged 20 ways a decision model can assist an A2UI turn. The catalog explores four questions:

1. How constrained do app developers actually want UI generation to be?
2. How much appetite do teams have for authoring templates, macros, or pattern files?
3. How should decision models interact with A2UI Express, server-side `@macro` definitions, and Client-Side Templates?
4. Which patterns eliminate the multi-second LLM latency bottleneck rather than only replacing the layout step?

## Quick Comparison of the 20 Ideas

Complexity estimates are rough non-test Python source lines on top of a shared decision client (`DecisionBatch` and `DecisionBackend`).

| ID | Idea | Primary Job of the Decision Model | Est. Size | Cuts LLM Latency? |
| ---: | :--- | :--- | :--- | :--- |
| 1 | UI gate, tier cascade, and catalog pruning | Decide if UI helps, pick tier, prune catalog | ~180 LOC | Partial (smaller prompt) |
| 2 | Template picker | Pick one of N authored surfaces | 100 to 150 LOC | Tool mode only |
| 3 | Gated templates | Toggle optional regions and variants in one surface | 200 to 300 LOC | Tool mode only |
| 4 | Decision-filled macros | Pick a `@macro` and fill its arguments | 250 to 350 LOC | Tool mode only |
| 5 | Tool-output pointer binder and ADK bypass | Bind raw MCP or ADK tool JSON to Express, `@macro`, or CST | ~350 LOC + 90 ADK | Yes (0 LLM tokens) |
| 6 | Prose-to-surface and Extract-and-Decide | Gate, pick workflow or template, verify extracted values | ~500 LOC | Yes (prose or 0 LLM) |
| 7 | Slot-filling forms | Pick tool, grade extracted field confidence | 400 to 600 LOC | Yes (0 LLM before form) |
| 8 | Skeleton first, LLM fills the blanks | Pick skeleton before LLM runs; LLM fills or replaces | 500 to 800 LOC | Yes (time to first paint) |
| 9 | Zero-shot tree composer from catalog schemas | 2-pass component selection and parent/order assembly | ~900 LOC | Tool mode only |
| 10 | Salience ranking over a default view | Score importance to order and collapse default blocks | 300 to 500 LOC | Tool mode only |
| 11 | Macro-backed patterns and rubric evolution | Replace `patterns.json` with macros; auto-tune rubrics | ~280 + 420 eval LOC | No (improves accuracy) |
| 12 | Markdown `.decision.md` grammar | Evaluate author-written Markdown question + Express files | 400 to 700 LOC | Tool mode only |
| 13 | Decision-backed agent functions | Answer submit-time or live checks via `callAgentFunction` | 150 to 300 LOC | Yes (interaction loop) |
| 14 | Live `SurfaceModel` questionnaire | Compile mounted widgets into multimodal questions | 300 to 500 LOC | Yes (live sessions) |
| 15 | Draft-input composer morphing | Pick card and completeness on each typing pause | 800 to 1,500 LOC | Yes (no LLM during type) |
| 16 | Reflex loop for live surfaces | Re-score severity and lead panel on incoming events | 500 to 800 LOC | Yes (skips LLM on events) |
| 17 | Context-adaptive and on-device variants | Pick density or layout variants from client context | 200 to 400+ LOC | Partial / Client-side |
| 18 | Decision critic and UX healer | Score or veto generated surfaces on factual rubrics | 300 to 500 LOC | No (adds ~150 ms) |
| 19 | Compiled decision trees | Evaluate an app-specific tree generated offline | 300 runtime + 2k tooling | Tool mode only |
| 20 | Next-action chips | Rank registered follow-up actions after a turn | ~100 LOC | Yes (0 LLM tokens) |

## How RFC 400.0000 Composes Selected Ideas

Instead of building all 20 ideas or one bespoke grammar, [RFC 400.0000](../400.0000-composed-decision-format.md) combines five small tracks from Groups A, B, and D:

- Idea 1 (Tier Cascade and Capability Gates) powers Call 1 routing (`DecisionCascadeRouter`). It decides whether to use a preset, bind a custom catalog, or abstain to `ExpressFormat`.
- Idea 3 (Gated Templates) lets the 14 Basic catalog archetypes toggle optional sections and variants in Call 2. This avoids creating hundreds of static templates.
- Idea 4 (Decision-Filled Macros) and Idea 11 (Macro-Backed Patterns) replace thousands of lines of JSON pattern definitions. Instead, 16 typed Python `@macro` blocks expand through `MacroExpander`.
- Idea 5 (Tool-Output Pointer Binder) powers Tier 2 zero-config binding for custom catalogs without presets. It inspects payload pointers and matches them against catalog schemas.

## Ideas Kept Optional or Deferred

Several promising ideas solve different parts of the turn lifecycle and remain independent extensions outside `DecisionFormat`:

- Latency-eliminating chat patterns: Skeleton-first streaming (Idea 8), prose-to-surface extraction (Idea 6), and slot-filling forms (Idea 7) cut time-to-first-paint. They run before or alongside the main LLM and require renderer loading states or a structured-extraction backend.
- Live-surface loops: Decision-backed `callAgentFunction` predicates (Idea 13), live questionnaires (Idea 14), input morphing (Idea 15), and reflex loops (Idea 16) run on mounted surfaces. They work with any inference format, including `ExpressFormat`.
- Safety and follow-ups: Post-turn factual critics (Idea 18) and next-action chip ranking (Idea 20) can wrap any generated surface without changing the core synthesis pipeline.

## Summary of Tradeoffs

The composed architecture targets the sweet spot between static templates and bespoke layout grammars:

- Static template pickers (Idea 2) are tiny (~150 LOC) but push maintenance onto every application author.
- A custom grammar for layouts achieves high coverage on structured prompts, but carries a 50k+ LOC maintenance burden and degrades sharply on open-ended tasks.
- Composing Ideas 1, 3, 4, 5, and 11 keeps the experimental footprint under 4,000 lines. It preserves zero-config custom catalog support and falls back to `ExpressFormat` when prompts exceed preset coverage.

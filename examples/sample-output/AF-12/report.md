# Should we move card payments to the new ledger this year?

Prepared for the steering group · AF-12 · Example Bank (fictional) · sample output

## Answer
Yes. Move card payments to the new ledger in Q2 and SEPA transfers once the bank certifies ISO 20022, expected in Q3 [1][2]. Card payments are most of the volume, so the first step delivers most of the benefit at the lowest risk. Waiting gains nothing: the old ledger loses vendor support in 2028 [3].

## Recommendation
1. Approve step one (card payments, Q2) now. Owner: Head of Payments.
2. Confirm the bank's certification date before committing to step two. Owner: Ledger team lead.
3. Prepare one month of dual booking as the fallback for step two. Owner: Finance operations.

## Findings

### Volume and benefit
Card payments are 70% of payment volume [1]. Reconciliation for them becomes automatic on the new ledger, which Finance estimates saves one day at every month-end close [4].

### Dependencies
SEPA transfers need ISO 20022 messages. The bank expects to certify its interface in Q3 [2]; until then SEPA must stay on the old ledger.

### Cost
About 3 people for 2 quarters, mostly in the Ledger team [1].

## Options compared

| Option | Cost | Risk | Time |
|---|---|---|---|
| Big bang (everything at once) | Low | High: one cut-over, no fallback | 1 quarter |
| Two steps (recommended) | Medium | Low | 2 quarters |
| Stay on the old ledger | Rising | Medium: out of support in 2028 | none |

## Confidence and gaps
- **Solid:** volume split [1], vendor support date [3].
- **Assumed:** the bank's Q3 date is an estimate, not a commitment [2].
- **Unknown:** the effect on the fraud-scoring job, which no one could confirm.

## Sources
1. Confluence, Payments space: "Payments overview" (fictional)
2. Email from the bank's integration team, 3 December (fictional)
3. Vendor notice: "Old Ledger end of support" (fictional)
4. Interview with the Head of Finance, 12 December (fictional)

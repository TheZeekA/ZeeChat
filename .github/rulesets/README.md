# Repository rulesets

These JSON files are the repository's protection rules, kept here so they can be re-applied or reviewed.
Both let the repository **Admin** role bypass them (`actor_id` 5, `bypass_mode: always`), so the owner can still push, merge and tag directly; everyone else needs a reviewed pull request and cannot delete or rewrite the default branch or release tags.

Apply (or re-apply) with an admin-authenticated `gh`:

```
gh api -X POST repos/TheZeekA/ZeeChat/rulesets --input .github/rulesets/protect-default-branch.json
gh api -X POST repos/TheZeekA/ZeeChat/rulesets --input .github/rulesets/protect-release-tags.json
```

To update an existing one, `gh api repos/TheZeekA/ZeeChat/rulesets` lists the ids, then use `-X PUT repos/TheZeekA/ZeeChat/rulesets/<id>`.

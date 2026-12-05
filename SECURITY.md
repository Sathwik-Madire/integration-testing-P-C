# Security

Report a vulnerability privately to the maintainers (do not open a public issue). Include the steps to reproduce and the files involved.

- Never commit `.env`, tokens, keys or customer documents. Credentials belong in the secret store (`npm run secrets:move` in `apps/studio`).
- Install the commit check once: `pip install pre-commit && pre-commit install` (it runs gitleaks).
- Dependencies are watched by Dependabot (`.github/dependabot.yml`).

Step 00: Readiness Check — Notes
Environment

Operating System: Windows
Terminal: Windows PowerShell
Repository: learn-mcp
Repository Status: Forked and cloned locally

Tool Versions
Tool	Version	Status
Node.js	Verified locally	Passed
npm	Verified locally	Passed
Git	Verified locally	Passed
Wrangler	Verified locally	Passed
Seven Readiness Checks
Check	Passed?	What I read / verified
1. Git and GitHub	Yes	Forked and cloned the official repository. Practiced reviewing changes, committing, tagging and pushing using GitHub Desktop.
2. The terminal	Yes	Used Windows PowerShell to execute commands, inspect outputs and work with environment variables. Verified that a session-specific environment variable is not automatically available in a new terminal session.
3. Reading TypeScript	Yes	Passed all three questions covering Zod validation, asynchronous functions, await, fetch and HTTP error handling.
4. HTTP, JSON and APIs	Yes	Inspected the GitHub REST API using curl.exe. Identified HTTP 200, the Content-Type header, the default branch (main), and understood HTTP 404 and Bearer authentication.
5. SQL basics	Yes	Passed all three questions covering JOIN, WHERE, GROUP BY, SUM, primary keys and foreign keys.
6. Keeping secrets safe	Yes	Verified the purpose of .dev.vars, .gitignore and Wrangler production secrets. Understood why exposed credentials must be revoked and rotated immediately.
7. Working with Claude in a Claude project	Yes	Worked with free coding agents and tested through Claude and ChatGPT web interfaces. Followed the human-in-the-loop principle and understood the importance of reviewing permissions and preventing unauthorized Git operations.
Security Verification
.dev.vars is excluded from Git.
.dev.vars.example is permitted as a template containing placeholders only.
Local secrets must never be committed to a public repository.
Production secrets are configured using wrangler secret put SECRET_NAME.
If a credential is exposed, revoke or rotate it immediately.
Reflection

What I learned:

I learned the fundamental skills required for the CCDV-F Bootcamp, including Git and GitHub, PowerShell, TypeScript, HTTP APIs, SQL and secure secret management. I also learned why developers must understand and review AI-generated code instead of blindly accepting it.

What was hard and how I got past it:

Understanding how different development concepts work together was challenging, particularly asynchronous TypeScript, SQL joins and environment variables. I worked through the practical questions and checked my understanding step by step.

What I will learn next on my own:

I will continue improving my TypeScript, Git, SQL and API development skills. I will also learn more about MCP architecture, Cloudflare Workers, PostgreSQL and secure application development before moving into the next hackathon step.

Step: 00 — Are You Ready? Readiness Check
Status: Completed
Next: Step 01 — Hello World: A Minimal Remote MCP Server on Cloudflare
import { runAgentEvalCli } from '../src/agent-evals/cli.ts';

process.exitCode = await runAgentEvalCli();

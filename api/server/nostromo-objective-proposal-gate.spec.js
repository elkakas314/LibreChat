'use strict';

const {
  PROPOSAL_ONLY_POLICY,
  withNostromoProposalOnlyInstructions,
  createProposalOnlyReadTurnRuntime,
  createObjectiveConfirmationGate,
} = require('./nostromo-objective-proposal-gate.cjs');

describe('NOSTROMO objective proposal gate', () => {
  it('adds the proposal-only policy after the configured model instructions', () => {
    const source = {
      name: 'nostromo-luna',
      preset: {
        endpoint: 'ChatGPT',
        model: 'gpt-6-luna',
        promptPrefix: 'Configured profile instructions say metadata runs automatically.',
      },
    };

    const result = withNostromoProposalOnlyInstructions(source);

    expect(result).not.toBe(source);
    expect(result.preset.promptPrefix).toBe(
      `Configured profile instructions say metadata runs automatically.\n${PROPOSAL_ONLY_POLICY}`,
    );
    expect(source.preset.promptPrefix).toBe('Configured profile instructions say metadata runs automatically.');
  });

  it('leaves other model specs and oversized prompts unchanged', () => {
    const other = { name: 'other', preset: { promptPrefix: 'instructions' } };
    const oversized = {
      name: 'nostromo-luna',
      preset: { endpoint: 'ChatGPT', model: 'gpt-6-luna', promptPrefix: 'x'.repeat(8192) },
    };

    expect(withNostromoProposalOnlyInstructions(other)).toBe(other);
    expect(withNostromoProposalOnlyInstructions(oversized)).toBe(oversized);
  });

  it('does not call MCP discovery during proposal interpretation', async () => {
    const discover = jest.fn(async () => ({ status: 'CANDIDATES' }));
    const runtime = { discover, execute: jest.fn() };
    const proposalRuntime = createProposalOnlyReadTurnRuntime(runtime);
    const result = await proposalRuntime.discover({}, {}, 'user-message-id');

    expect(result).toEqual({
      status: 'UNSUPPORTED',
      authority: false,
      sourceUserMessageId: 'user-message-id',
    });
    expect(discover).not.toHaveBeenCalled();
    expect(proposalRuntime.execute).toBe(runtime.execute);
  });

  it('allows metadata dispatch after authentication and leaves preview available', () => {
    const requireJwtAuth = jest.fn((_req, _res, next) => next());
    const gate = createObjectiveConfirmationGate(requireJwtAuth);
    const metadata = {
      method: 'POST',
      path: '/conversation-id/execute-metadata-turn',
    };
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    gate(metadata, res, next);

    expect(requireJwtAuth).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalledWith(409);

    const previewNext = jest.fn();
    gate({ method: 'POST', path: '/conversation-id/preview' }, res, previewNext);
    expect(previewNext).toHaveBeenCalledTimes(1);
  });

  it('does not replace the authentication failure response', () => {
    const requireJwtAuth = jest.fn((_req, res) => res.status(401).json({ error: 'UNAUTHORIZED' }));
    const gate = createObjectiveConfirmationGate(requireJwtAuth);
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    gate({ method: 'POST', path: '/conversation-id/execute-metadata-turn' }, res, next);

    expect(requireJwtAuth).toHaveBeenCalledWith(
      expect.any(Object),
      expect.any(Object),
      expect.any(Function),
    );
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(next).not.toHaveBeenCalled();
  });
});

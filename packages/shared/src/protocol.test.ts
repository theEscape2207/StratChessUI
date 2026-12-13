import { describe, expect, it } from 'vitest';
import {
  appendTranscript,
  canHint,
  MAX_FEN_LENGTH,
  MAX_LINE_PLIES,
  MAX_MESSAGE_BYTES,
  parseClientMessage,
  TRANSCRIPT_LINES,
  type TranscriptLine,
} from './protocol.ts';

const newGame = (limit: unknown, humanColor: unknown = 'black') =>
  parseClientMessage(JSON.stringify({ type: 'new-game', humanColor, engineId: 'x', limit }));

describe('protocol', () => {
  it('accepts a new game with a depth or move-time limit inside the ranges', () => {
    expect(newGame({ depth: 12 })).toEqual({
      type: 'new-game',
      humanColor: 'black',
      engineId: 'x',
      limit: { depth: 12 },
    });
    expect(newGame({ movetimeMs: 100 })).toMatchObject({ limit: { movetimeMs: 100 } });
  });

  it('refuses limits outside the ranges, and unknown sides', () => {
    for (const limit of [{ depth: 0 }, { depth: 41 }, { depth: 2.5 }, { movetimeMs: 60_001 }, {}]) {
      expect(newGame(limit)).toBeUndefined();
    }
    expect(newGame({ depth: 5 }, 'red')).toBeUndefined();
  });

  it('accepts a level inside the range instead of a limit, but never both or neither', () => {
    const request = (fields: object) =>
      parseClientMessage(
        JSON.stringify({ type: 'new-game', humanColor: 'white', engineId: 'x', ...fields }),
      );
    expect(request({ level: 2 })).toEqual({
      type: 'new-game',
      humanColor: 'white',
      engineId: 'x',
      level: 2,
    });
    for (const level of [0, 6, 2.5, '2', null]) expect(request({ level })).toBeUndefined();
    expect(request({ level: 2, limit: { depth: 1 } })).toBeUndefined();
    expect(request({})).toBeUndefined();
  });

  it('accepts a fixed strength alone instead of a limit or level', () => {
    const request = (fields: object) =>
      parseClientMessage(
        JSON.stringify({ type: 'new-game', humanColor: 'white', engineId: 'x', ...fields }),
      );
    expect(request({ fixed: true })).toEqual({
      type: 'new-game',
      humanColor: 'white',
      engineId: 'x',
      fixed: true,
    });
    for (const fixed of [false, 'true', 1, null]) expect(request({ fixed })).toBeUndefined();
    expect(request({ fixed: true, limit: { depth: 1 } })).toBeUndefined();
    expect(request({ fixed: true, level: 2 })).toBeUndefined();
  });

  it('passes a start FEN on for the server to check, refusing one far too long to be a FEN', () => {
    const request = (fen: unknown) =>
      parseClientMessage(
        JSON.stringify({
          type: 'new-game',
          humanColor: 'white',
          engineId: 'x',
          limit: { depth: 1 },
          fen,
        }),
      );
    expect(request('anything')).toMatchObject({ fen: 'anything' });
    expect(request('x'.repeat(MAX_FEN_LENGTH))).toMatchObject({ fen: 'x'.repeat(MAX_FEN_LENGTH) });
    expect(request('x'.repeat(MAX_FEN_LENGTH + 1))).toBeUndefined();
    expect(request(42)).toBeUndefined();
  });

  it('accepts a request for analysis only as true, and carries none unless asked', () => {
    const base = { type: 'new-game', humanColor: 'white', engineId: 'x', level: 2 };
    const request = (analysis: unknown) =>
      parseClientMessage(JSON.stringify({ ...base, analysis }));
    expect(request(true)).toEqual({ ...base, analysis: true });
    expect(request(undefined)).toEqual(base);
    for (const analysis of [false, 'true', 1, null]) expect(request(analysis)).toBeUndefined();
  });

  it('accepts a resignation, dropping anything sent with it', () => {
    const raw = JSON.stringify({ type: 'resign', result: 'white' });
    expect(parseClientMessage(raw)).toEqual({ type: 'resign' });
  });

  it('accepts a takeback, dropping anything sent with it', () => {
    const raw = JSON.stringify({ type: 'takeback', plies: 7 });
    expect(parseClientMessage(raw)).toEqual({ type: 'takeback' });
  });

  it('accepts a hint request, dropping anything sent with it', () => {
    const raw = JSON.stringify({ type: 'hint', stage: 2 });
    expect(parseClientMessage(raw)).toEqual({ type: 'hint' });
  });

  it('accepts analysis of a ply as a whole number from 0, leaving the range to the server', () => {
    const analyse = (ply: unknown) => parseClientMessage(JSON.stringify({ type: 'analyse', ply }));
    expect(analyse(0)).toEqual({ type: 'analyse', ply: 0 });
    expect(analyse(500)).toEqual({ type: 'analyse', ply: 500 });
    for (const ply of [-1, 1.5, '2', null, undefined]) expect(analyse(ply)).toBeUndefined();
    const stop = JSON.stringify({ type: 'analyse-stop', ply: 3 });
    expect(parseClientMessage(stop)).toEqual({ type: 'analyse-stop' });
  });

  it('accepts a side line of up to the limit, leaving its moves to the server', () => {
    const raw = (line: unknown) => JSON.stringify({ type: 'analyse', ply: 2, line });
    const analyse = (line: unknown) => parseClientMessage(raw(line));
    expect(analyse(['e2e4', 'a7a8q'])).toEqual({
      type: 'analyse',
      ply: 2,
      line: ['e2e4', 'a7a8q'],
    });
    const longest = Array.from({ length: MAX_LINE_PLIES }, () => 'a7a8q');
    expect(raw(longest).length).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(analyse(longest)).toMatchObject({ line: longest });
    expect(analyse([...longest, 'a7a8q'])).toBeUndefined();
    for (const line of [[], 'e2e4', null, { 0: 'e2e4' }, [42], ['e2e4', null], ['e2e'], ['a7a8qq']])
      expect(analyse(line)).toBeUndefined();
  });

  it('allows a hint on the human turn: a first stage while any are left, a second for free', () => {
    const human = { phase: 'human', hintsLeft: 1 } as const;
    expect(canHint(human)).toBe(true);
    expect(canHint({ ...human, hintsLeft: 0 })).toBe(false);
    expect(canHint({ ...human, hintsLeft: 0, hint: { from: 'e2' } })).toBe(true);
    expect(canHint({ ...human, hint: { from: 'e2', to: 'e4' } })).toBe(false);
    for (const phase of ['starting', 'thinking', 'over'] as const)
      expect(canHint({ ...human, phase })).toBe(false);
  });

  it('keeps the newest lines of a transcript', () => {
    const line = (i: number): TranscriptLine => ({ dir: 'received', text: `${i}` });
    const lines = Array.from({ length: TRANSCRIPT_LINES - 1 }, (_, i) => line(i));
    const appended = appendTranscript(lines, [line(-1), line(-2)]);
    expect(appended).toHaveLength(TRANSCRIPT_LINES);
    expect(appended[0]).toEqual(line(1));
    expect(appended.slice(-2)).toEqual([line(-1), line(-2)]);
  });
});

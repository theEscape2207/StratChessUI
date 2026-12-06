import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LIMITS, parseProfiles } from './profiles.ts';

const BASE = resolve('/host/config');

describe('engine profiles', () => {
  it('resolves relative paths against the config file and caps Threads and Hash', () => {
    const [profile] = parseProfiles(
      {
        engines: [
          {
            id: 'stratchess',
            executable: 'engines/StratChessEvolved.exe',
            cwd: 'engines',
            options: { Threads: 64, Hash: 4096, Contempt: 10 },
          },
        ],
      },
      BASE,
    );
    expect(profile).toEqual({
      id: 'stratchess',
      name: 'stratchess',
      executable: resolve(BASE, 'engines/StratChessEvolved.exe'),
      args: [],
      cwd: resolve(BASE, 'engines'),
      options: { Threads: LIMITS.maxThreads, Hash: LIMITS.maxHashMiB, Contempt: 10 },
      levels: false,
      analysis: false,
    });
  });

  it('marks a profile that plays levels', () => {
    const [profile] = parseProfiles(
      { engines: [{ id: 'x', executable: 'e', levels: true }] },
      BASE,
    );
    expect(profile!.levels).toBe(true);
  });

  it('marks one analysis profile, which plays no levels', () => {
    const engines = [
      { id: 'play', executable: 'e' },
      { id: 'deep', executable: 'e', analysis: true },
    ];
    expect(parseProfiles({ engines }, BASE).map((p) => p.analysis)).toEqual([false, true]);
    const twice = [...engines, { id: 'deeper', executable: 'e', analysis: true }];
    expect(() => parseProfiles({ engines: twice }, BASE)).toThrow(
      'only one analysis profile allowed: deep, deeper',
    );
    const levelled = [{ id: 'x', executable: 'e', analysis: true, levels: true }];
    expect(() => parseProfiles({ engines: levelled }, BASE)).toThrow(
      'engines[0]: an analysis profile cannot play levels',
    );
    const loose = [{ id: 'x', executable: 'e', analysis: 'yes' }];
    expect(() => parseProfiles({ engines: loose }, BASE)).toThrow('engines[0].analysis');
  });

  it('keeps an elo, for no profile that plays levels or analyses', () => {
    const parse = (fields: object) =>
      parseProfiles({ engines: [{ id: 'x', executable: 'e', ...fields }] }, BASE)[0]!;
    expect(parse({ elo: 1300 }).elo).toBe(1300);
    expect(parse({})).not.toHaveProperty('elo');
    for (const elo of [0, -1, 1300.5, '1300', true, null])
      expect(() => parse({ elo })).toThrow('engines[0].elo: expected a positive integer');
    for (const flag of ['levels', 'analysis'])
      expect(() => parse({ elo: 1300, [flag]: true })).toThrow(
        'engines[0]: a profile with elo cannot play levels or analyse',
      );
  });

  it.each(['UCI_LimitStrength', 'uci_elo'])(
    'rejects %s as an option, which would weaken verdicts and hints too',
    (name) => {
      const engines = [{ id: 'x', executable: 'e', options: { [name]: 1300 } }];
      expect(() => parseProfiles({ engines }, BASE)).toThrow(
        `engines[0].options.${name}: set "elo" instead`,
      );
    },
  );

  it.each(['Threads', 'hAsH'])(
    'rejects invalid %s values with the profile field identified',
    (name) => {
      for (const value of [
        true,
        false,
        '',
        ' \t ',
        0,
        -1,
        1.5,
        4096.5,
        NaN,
        Infinity,
        -Infinity,
        'NaN',
        'Infinity',
        'many',
        '0',
        '-1',
        '1.5',
        '4096.5',
        '8\r',
        '8\n',
        '8\0',
        null,
        [],
        {},
      ]) {
        expect(() =>
          parseProfiles(
            { engines: [{ id: 'x', executable: 'e', options: { [name]: value } }] },
            BASE,
          ),
        ).toThrow(`engines[0].options.${name}`);
      }
    },
  );

  it('leaves unrelated option types and case variants unchanged without mutating raw options', () => {
    const options = {
      Threads: '64',
      Hash: '4096',
      Contempt: '10',
      contempt: 20,
      SingularExtensions: false,
      Style: 'quiet',
    };
    const [profile] = parseProfiles({ engines: [{ id: 'x', executable: 'e', options }] }, BASE);
    expect(profile!.options).toEqual({
      ...options,
      Threads: LIMITS.maxThreads,
      Hash: LIMITS.maxHashMiB,
    });
    expect(options.Threads).toBe('64');
    expect(options.Hash).toBe('4096');
  });

  it('rejects malformed profiles with the field at fault', () => {
    expect(() => parseProfiles({}, BASE)).toThrow('expected { "engines"');
    expect(() => parseProfiles({ engines: [{ id: 'x' }] }, BASE)).toThrow('engines[0].executable');
    expect(() => parseProfiles({ engines: [{ id: 'Bad Id', executable: 'e' }] }, BASE)).toThrow(
      'engines[0].id',
    );
    expect(() =>
      parseProfiles({ engines: [{ id: 'x', executable: 'e', args: 'a' }] }, BASE),
    ).toThrow('args');
    expect(() =>
      parseProfiles({ engines: [{ id: 'x', executable: 'e', options: { Hash: [1] } }] }, BASE),
    ).toThrow('options.Hash');
    expect(() =>
      parseProfiles({ engines: [{ id: 'x', executable: 'e', levels: 'yes' }] }, BASE),
    ).toThrow('engines[0].levels');
    expect(() =>
      parseProfiles(
        {
          engines: [
            { id: 'x', executable: 'e' },
            { id: 'x', executable: 'f' },
          ],
        },
        BASE,
      ),
    ).toThrow('duplicate engine id: x');
  });
});

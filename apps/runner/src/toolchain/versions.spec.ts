import { describe, expect, it } from 'vitest';
import {
  downloadSpec,
  parseRequest,
  pickVersion,
  versionNumber,
  type InstalledVersion,
} from './versions.js';

const v = (version: string, path: string | null = `/opt/mise/${version}`): InstalledVersion => ({
  version,
  path,
});

describe('parseRequest', () => {
  it.each([
    ['20', '20'],
    ['v20.11.1', '20.11.1'],
    ['>=18 <21', '>=18 <21'],
    ['^20.11', '^20.11'],
    ['lts/iron', '20.x'],
    ['node', '*'],
  ])('reads Node %s', (spec, range) => {
    expect(parseRequest('node', spec)).toEqual({ kind: 'range', range });
  });

  it('reads Node LTS aliases', () => {
    expect(parseRequest('node', 'lts/*')).toEqual({ kind: 'lts' });
    expect(parseRequest('node', 'lts')).toEqual({ kind: 'lts' });
    expect(parseRequest('node', 'lts/unknown-name')).toBeNull();
  });

  it.each([
    ['3.12', '3.12'],
    ['3.12.1', '3.12.1'],
    ['python-3.11.4', '3.11.4'],
    ['cpython-3.13', '3.13'],
    ['3.13t', '3.13'],
    ['>=3.9,<3.13', '>=3.9 <3.13'],
    ['~=3.10', '>=3.10 <4'],
    ['~=3.10.1', '>=3.10.1 <3.11'],
    ['==3.11.*', '3.11.x'],
    ['>=3.9, !=3.10.0', '>=3.9'],
    ['^3.10', '^3.10'],
  ])('reads Python %s', (spec, range) => {
    expect(parseRequest('python', spec)).toEqual({ kind: 'range', range });
  });

  it('leaves other Python implementations alone', () => {
    expect(parseRequest('python', 'pypy3.10')).toBeNull();
  });

  it.each([
    ['21', '21.x'],
    ['temurin-21.0.2+13.0.LTS', '21.x'],
    ['17.0.9-tem', '17.x'],
    ['1.8', '8.x'],
  ])('reads Java %s as its major', (spec, range) => {
    expect(parseRequest('java', spec)).toEqual({ kind: 'range', range });
  });

  it.each([
    ['3.3.0', '3.3.0'],
    ['ruby-3.2.2', '3.2.2'],
    ['~> 3.2', '>=3.2 <4'],
    ['~> 3.2.0', '>=3.2.0 <3.3'],
  ])('reads Ruby %s', (spec, range) => {
    expect(parseRequest('ruby', spec)).toEqual({ kind: 'range', range });
  });

  it('returns null for what isn’t a version', () => {
    expect(parseRequest('node', '')).toBeNull();
    expect(parseRequest('ruby', 'jruby-9.4')).toBeNull();
    expect(parseRequest('python', 'not a version')).toBeNull();
  });
});

describe('versionNumber', () => {
  it('reads vendor-prefixed and short versions', () => {
    expect(versionNumber('temurin-21.0.5+11.0.LTS')?.version).toBe('21.0.5');
    expect(versionNumber('3.12')?.version).toBe('3.12.0');
  });
});

describe('pickVersion', () => {
  const nodes = [v('20.19.2'), v('24.4.0')];
  const system = v('22.21.0', null);

  it('keeps the default when it satisfies the request', () => {
    expect(pickVersion({ kind: 'range', range: '>=18' }, nodes, system)).toBe(system);
  });

  it('takes the newest installed version that satisfies it otherwise', () => {
    expect(pickVersion({ kind: 'range', range: '20' }, nodes, system)).toEqual(v('20.19.2'));
    expect(pickVersion({ kind: 'range', range: '>=23' }, nodes, system)).toEqual(v('24.4.0'));
  });

  it('takes the newest even major for lts', () => {
    expect(pickVersion({ kind: 'lts' }, [...nodes, v('25.1.0')], system)).toEqual(v('24.4.0'));
  });

  it('returns null when nothing satisfies it', () => {
    expect(pickVersion({ kind: 'range', range: '18' }, nodes, system)).toBeNull();
  });

  it('matches Java by major, whatever the vendor', () => {
    const javas = [v('temurin-17.0.13+11'), v('temurin-21.0.5+11.0.LTS')];
    expect(pickVersion({ kind: 'range', range: '17.x' }, javas, null)).toEqual(javas[0]);
  });
});

describe('downloadSpec', () => {
  it('asks for a major, a minor or the exact version', () => {
    expect(downloadSpec('node', { kind: 'range', range: '18' })).toBe('18');
    expect(downloadSpec('node', { kind: 'range', range: '>=18.4 <19' })).toBe('18');
    expect(downloadSpec('python', { kind: 'range', range: '3.9' })).toBe('3.9');
    expect(downloadSpec('python', { kind: 'range', range: '3.9.18' })).toBe('3.9.18');
    expect(downloadSpec('ruby', { kind: 'range', range: '>=3.1 <4' })).toBe('3.1');
    expect(downloadSpec('java', { kind: 'range', range: '11.x' })).toBe('temurin-11');
  });

  it('asks for lts and latest by name', () => {
    expect(downloadSpec('node', { kind: 'lts' })).toBe('lts');
    expect(downloadSpec('node', { kind: 'range', range: '*' })).toBe('latest');
  });

  it('returns null for a range open at the bottom', () => {
    expect(downloadSpec('node', { kind: 'range', range: '<16' })).toBeNull();
  });
});

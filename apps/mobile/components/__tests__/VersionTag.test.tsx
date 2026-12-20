import { describe, expect, it } from '@jest/globals';
import { render, screen } from '@testing-library/react-native';
import React from 'react';
import appJson from '../../app.json';
import { APP_VERSION } from '../../lib/version';
import { VersionTag } from '../VersionTag';

// 用户靠这个小标签确认"线上已经是新版"——所以它必须跟 app.json 的版本号一致,
// 不能是另一处手写、忘了改的数字。
describe('VersionTag', () => {
  it('APP_VERSION 就是 app.json 里的版本号', () => {
    expect(APP_VERSION).toBe(appJson.expo.version);
  });

  it('显示 v + 版本号', () => {
    render(<VersionTag />);
    expect(screen.getByText(`v${APP_VERSION}`)).toBeTruthy();
  });

  it('带构建号时一并显示,方便区分同版本的两次发布', () => {
    render(<VersionTag build="b924fff" />);
    expect(screen.getByText(`v${APP_VERSION} · b924fff`)).toBeTruthy();
  });
});

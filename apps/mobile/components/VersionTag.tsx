import React from 'react';
import { StyleSheet } from 'react-native';
import { APP_VERSION, BUILD_SHA } from '../lib/version';
import { Text } from './ui';

/** 标题旁的小号版本标签:让人一眼确认线上是不是新版。 */
export function VersionTag({ build = BUILD_SHA }: { build?: string }) {
  const label = build ? `v${APP_VERSION} · ${build}` : `v${APP_VERSION}`;
  return (
    <Text variant="muted" tone="muted" style={styles.tag}>
      {label}
    </Text>
  );
}

const styles = StyleSheet.create({
  tag: { fontSize: 11, opacity: 0.7 },
});

#!/usr/bin/env node
// harness-a 合成接手端入口:本 harness 的差异只剩标签常量;逻辑在共享实现。
import { runReceiver } from '../shared/receiver-worker-core.mjs';

runReceiver({
  defaultLabel: 'harness-a',
  failTag: 'HARNESS_A_RECEIVER_FAIL',
  okTag: 'HARNESS_A_HANDOFF_OK',
});

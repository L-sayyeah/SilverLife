# normalizeQuery 模块契约（H0 样例）

## 代码与测试

- [源码](../../src/normalize-query.ts)
- [测试](../../tests/normalize-query.test.ts)

## API

`normalizeQuery(input: string): string`

## 约定行为

移除输入首尾空白并将连续空白合并为单个空格。不纠正语义、拼写或标点；不读取文件和网络。

## 验收

- `"  hello   world "` → `"hello world"`
- `"   "` → `""`
- `"你好    世界"` → `"你好 世界"`

修改模块后应运行类型检查、单元测试，并在行为发生变化时更新本说明。测试是否通过以真实运行结果为准。

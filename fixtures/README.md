# 数据夹具

本目录是快照库演示与自动验证使用的自带素材，由 scripts/make-fixtures.ts 确定性生成
（运行 npm run fixtures 可重建）。

- `studio-v1/`：第一组定稿素材（项目配置、脚本、镜头帧、logo）。
- `studio-v2/`：修订版；`scenes/shot01/frame_002.dat` 与 `assets/logo.dat` 和 v1 字节完全相同（跨版本去重），
  并新增 `scenes/shot02/frame_001.dat`、重绘 `frame_001.dat`。
- `studio-v3/`：结尾终版，内容与 v1/v2 不相交。
- `duplicate-demo/`：两个不同相对路径下的字节完全相同文件（跨路径去重）。
- `manifest.json`：每个文件的相对路径、sha256、字节数，供验证脚本核对。

所有文件均为普通文件；`.dat` 内是带可读头部的确定性字节，模拟动画帧素材。

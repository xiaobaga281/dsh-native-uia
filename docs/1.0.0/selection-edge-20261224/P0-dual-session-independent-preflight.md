# 双角色验收临时脚本独立最终复核附录

针对实际冻结 probe-dual-corrected.mjs（e9b8c06b1fa57962e597fdc5e7e671bd9ab5bae2b349ef76381c135070e8bfde）和候选V3启动链，独立审核代理再次执行纯数据预演，未启动实机：
- 实际现行 public bridge + 同一完整修复探针 source（仅测试导出），20/20 双框架模拟独立业务提交、24/24 负控；独立 summary SHA256 b84fa0b6403b8dc6ccafe0f808cd6d52a5f15217938da5cadadb16545b40a950，输出目录 offline-full-bridge-1798106119575。与主预演摘要逐字节一致。
- Acorn scope-aware AST 检查：探针98 scope/1023引用，V3 launcher22 scope/346引用，TDZ、重复 lexical、shadow全部为0；旧实际失败源独立准确查出5个使用前初始化引用并执行纯分支重现旧 ReferenceError。
- 真实 guardian main 源纯 stub 15/15，覆盖鼠标、前台、两者、desktop变化、无法观察、90秒超时、缺marker、进程残留、最终采样、无许可等；所有 test-owned job/handles清理。真实 launcher 尾部完成逻辑 12/12，非零退出/信号/超时/partial/错误/summary缺失或歧义等不能报业务成功。
- V3启动前 hash/scope 验证实际源码抽取4/4：正确的两候选exe hash可通过，改字节的任一候选模拟拒、无新会话授权拒；静态核验 child fixture 路径和 P0_FIX 同一目录，guardian→V3 launcher→corrected probe准确连接。未启动候选。
- 最终待现实验证的层级不变：双应用正式授权/绑定/树2/2真实完成，业务操作、独立选择回执和对应实机新树仍无；不能把纯 stub 成功率当产品实机成功率。V3若用户以后选择单独批准具体路径，守卫任一变化依原机制立即释放，首个最小目标只取实际独立业务事件+同窗新树，未获不重发、不承诺通过。
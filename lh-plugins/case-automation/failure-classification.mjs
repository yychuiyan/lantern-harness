export function classifyAutomationFailure(messages) {
  const text = (Array.isArray(messages) ? messages : [messages])
    .filter(Boolean)
    .map(String)
    .join('\n');
  if (/missing[_ ]role|角色未绑定|缺少角色/i.test(text)) return 'missing_role';
  if (/session.?expired|storageState|登录态.*(失效|过期)|token.*expired|401/i.test(text)) {
    return 'role_session_expired';
  }
  if (/permission|forbidden|403|无权限|权限不足/i.test(text)) return 'role_permission_mismatch';
  if (/login|登录失败|用户名|密码/i.test(text)) return 'login';
  if (/locator|strict mode|selector|not found|waiting for|元素.*(找不到|不可见)/i.test(text)) {
    return 'locator';
  }
  if (/test data|测试数据|数据不存在|缺少数据/i.test(text)) return 'test_data';
  if (/expect|assertion|断言|toEqual|toContain/i.test(text)) return 'assertion';
  if (/ECONN|network|网络|服务.*(不可用|异常)|timeout|超时/i.test(text)) return 'environment';
  return text ? 'dependency' : '';
}

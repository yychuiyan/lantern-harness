/** 内置用例目录与侧栏菜单同名；旧目录只用于升级兼容。 */
export const CASE_DIRECTORIES = [
  { id: 'functional', navId: 'cases', legacy: '功能测试', folder: '功能测试用例' },
  { id: 'performance', navId: 'casePerformance', legacy: '性能测试', folder: '性能测试用例' },
  { id: 'api', navId: 'caseApi', legacy: '接口测试', folder: '接口测试用例' },
  { id: 'automation', navId: 'caseAutomation', legacy: '自动化测试', folder: '自动化测试用例' },
];

export function normalizeCaseFolder(id, folder) {
  const def = CASE_DIRECTORIES.find((item) => item.id === id);
  return def && (!folder || folder === def.legacy) ? def.folder : folder;
}

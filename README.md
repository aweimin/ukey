# ukey-skf

GM/T 0016 智能密码钥匙（UKey）密码应用接口的 TypeScript 客户端。通过本地 WebSocket 服务调用 UKey 控件，在浏览器或 Node 中以 Promise 方式完成设备枚举、PIN 验证、证书与密钥管理、签名验签、加解密、摘要和文件操作。

## 特性

- 两套 API：`UKeyClient` 返回解析后的结构化结果，`UKeyWebSocketClient` 返回控件原始报文。
- 完整覆盖 GM/T 0016 的设备、应用、容器、密钥、密码运算和文件管理接口。
- TypeScript 类型定义开箱即用，响应体区分成功与失败，PIN 错误附带剩余重试次数。
- 同时提供 ESM、CommonJS 和 UMD 构建产物。

## 安装

```bash
npm install ukey-skf
```

## 前置条件

- 本机已安装 UKey 设备驱动及对应的控件服务，服务默认监听 `wss://127.0.0.1:1237`（可通过 `init(url)` 修改）。
- 构造客户端时需要传入控件提供方给出的 CLSID。
- 浏览器中使用自签名证书的本地服务时，需先信任该证书；Node 环境需要运行时提供全局 `WebSocket`（Node 22+ 默认可用）。

## 快速开始

```ts
import { UKeyClient, RSA_KEY_LENGTH_MAP, UKeyUtils } from 'ukey-skf';

const CLSID = '<控件 CLSID>';
const client = new UKeyClient(CLSID);

client.onclose = (event) => console.warn('连接已关闭', event);
client.onerror = (event) => console.warn('连接异常', event);

await client.init(); // 默认 wss://127.0.0.1:1237
await client.loadModule();

// 枚举并连接设备
const devices = await client.enumDev(true);
if (!devices.success || devices.data.length === 0) {
	throw new Error(devices.success ? '未检测到 UKey' : devices.error.message);
}
const dev = await client.connectDev(devices.data[0]);
if (!dev.success) throw new Error(dev.error.message);

// 打开应用并验证用户 PIN（pinType: 1 用户 PIN，0 管理员 PIN）
const apps = await client.enumApplication(dev.data);
if (!apps.success || apps.data.length === 0) {
	throw new Error(apps.success ? '未找到应用' : apps.error.message);
}
const app = await client.openApplication(dev.data, apps.data[0]);
if (!app.success) throw new Error(app.error.message);
const pin = await client.verifyPIN(app.data, 1, '123456');
if (!pin.success) {
	console.warn('PIN 错误，剩余重试次数:', pin.error.remainingAttempts);
	throw new Error(pin.error.message);
}

// 打开容器，生成 RSA 密钥对并签名
const containers = await client.enumContainer(app.data);
if (!containers.success || containers.data.length === 0) {
	throw new Error(containers.success ? '未找到容器' : containers.error.message);
}
const con = await client.openContainer(app.data, containers.data[0]);
if (!con.success) throw new Error(con.error.message);
const keyPair = await client.genRSAKeyPair(con.data, RSA_KEY_LENGTH_MAP.RSA2048);
if (!keyPair.success) throw new Error(keyPair.error.message);

const hexData = UKeyUtils.toHexString('待签名内容');
const signature = await client.rsaSignData(con.data, hexData);
if (signature.success) console.log('签名结果:', signature.data);

// 关闭句柄与连接
await client.closeContainer(con.data);
await client.closeApplication(app.data);
await client.disConnectDev(dev.data);
await client.close();
```

所有 `UKeyClient` 方法都返回 Promise，业务失败不会抛异常，而是通过 `success: false` 和 `error` 表达；只有 WebSocket 连接或控件调用本身失败才会 reject。

## 响应结构

```ts
type UKeyResponse<T> =
	| { success: true; result: boolean; response: string; data: T }
	| { success: false; result: boolean; response: string; error: UKeyError };

interface UKeyError {
	code: number; // 十进制错误码
	value: string; // 十六进制错误码字符串
	message: string; // 错误描述
	messageId: string; // 错误标识
}

// verifyPIN / changePIN 的失败响应中，error 额外包含 remainingAttempts
```

- `result` 与 `response` 是控件返回的原始字段；`success` 与 `data` / `error` 是本库解析后的结果。
- 未收录在错误码表中的错误码也会按实际码值返回（`messageId` 为 `unknown`），不会被误判为成功。

## 使用底层客户端

需要直接处理控件报文时，可使用 `UKeyWebSocketClient`。其方法与控件接口同名，返回 `{ result, response }`，不做报文解析：

```ts
import { UKeyWebSocketClient } from 'ukey-skf';

const raw = new UKeyWebSocketClient('<控件 CLSID>');
await raw.init();
await raw.loadModule();

const { result, response } = await raw.enumDev(true);
if (result) console.log(response); // 原始十六进制报文

await raw.close();
```

## 功能一览

| 类别       | 主要方法                                                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 设备管理   | `enumDev`、`connectDev`、`getDevInfo`、`setLabel`、`disConnectDev`                                                                                   |
| 应用与 PIN | `enumApplication`、`openApplication`、`verifyPIN`、`changePIN`、`closeApplication`                                                                   |
| 容器与证书 | `enumContainer`、`createContainer`、`openContainer`、`getContainerType`、`importCertificate`、`exportCertificate`、`exportPublicKey`                 |
| 密钥与签名 | `genRSAKeyPair`、`genECCKeyPair`、`importRSAKeyPair`、`importECCKeyPair`、`rsaSignData`、`eccSignData`、`rsaExportSessionKey`、`eccExportSessionKey` |
| 加解密     | `encryptInit`、`encrypt`、`encryptUpdate`、`encryptFinal`                                                                                            |
| 摘要       | `digestInit`、`digest`、`digestUpdate`、`digestFinal`                                                                                                |
| 文件       | `enumSKFile`、`getSKFileInfo`、`createSKFile`、`readSKFile`、`writeSKFile`、`deleteSKFile`                                                           |
| 其他       | `genRandomData`、`closeHandle`、`close`                                                                                                              |

## 工具与常量

- `UKeyUtils`：`toHexString`、`hexToAscii`、`hexToInt`、`intToHex`、`intToBigHex`、`reverseHex`、`getResponseCode`、`checkResponse` 等十六进制与报文工具。
- 错误码：`getErrorCodeByCode`、`getErrorCodeByHexString`、`getErrorCodeByKey`、`isSuccessCode`、`ERROR_CODE_LIST`、`ERROR_CODE_MAP`、`searchErrorCodesByDescription`。
- 算法常量：`ALGORITHM_IDS` / `getAlgorithmId`、`HASHALGO_IDS` / `getHashAlgId`、`RSA_KEY_LENGTH_MAP`。
- 类型定义：`UKeyResponse`、`UKeyPinResponse`、`UKeyHandleResponse`、`UKeyListResponse`、`RsaPublicKeyBlob`、`EccPublicKeyBlob`、`EccSignatureBlob`、`DevInfo`、`ContainerType`、`FileAttribute` 等。

## 开发

```bash
pnpm install
pnpm lint
pnpm test
pnpm build   # 生成 lib/（CJS）、es/（ESM）、dist/（UMD）
```

## 参考标准

- [GM/T 0016-2023 智能密码钥匙密码应用接口规范](http://www.gmbz.org.cn/main/viewfile/20240628173223234537.html)
- [GM/T 0016-2012 智能密码钥匙密码应用接口规范](https://github.com/TjFish/GM-Standards/blob/master/%E7%8E%B0%E8%A1%8C%E6%A0%87%E5%87%86/GMT%200016-2012%20%E6%99%BA%E8%83%BD%E5%AF%86%E7%A0%81%E9%92%A5%E5%8C%99%E5%AF%86%E7%A0%81%E5%BA%94%E7%94%A8%E6%8E%A5%E5%8F%A3%E8%A7%84%E8%8C%83.pdf)
- [国家密码管理局标准公告](http://www.gmbz.org.cn/main/bzlb.html)
- [国家标准全文公开系统](https://openstd.samr.gov.cn/bzgk//std/)

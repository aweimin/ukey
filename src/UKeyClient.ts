import { getErrorCodeByCode, getErrorCodeByHexString } from './ErrorCode';
import { UKeyUtils } from './UKeyUtils';
import { UKeyWebSocketClient } from './UKeyWebSocketClient';
import { AlgorithmId, HashAlgId } from './constants';
import {
	ContainerType,
	DevInfo,
	EccCipherBlob,
	EccPublicKeyBlob,
	EccSessionKey,
	EccSignatureBlob,
	FileAttribute,
	RSAKeyLength,
	RsaPublicKeyBlob,
	RsaSessionKey,
	UKeyError,
	UKeyErrorResponse,
	UKeyPinError,
	UKeyPinErrorResponse,
	UKeyPinResponse,
	UKeyResponse,
	UKeySuccessResponse,
	UKeyWebSocketResponse,
} from './types';

const getDefaultErrorCode = (): UKeyError => {
	return {
		code: 0x0a000001,
		value: '0a000001',
		message: '',
		messageId: 'sar_fail',
	};
};

class UKeyClient {
	private readonly ukeyWebSocketClient: UKeyWebSocketClient;
	private readonly clsid: string;
	public onclose: ((event: CloseEvent) => any) | null = null;
	public onerror: ((event: Event) => any) | null = null;

	constructor(clsid: string) {
		this.clsid = clsid;
		this.ukeyWebSocketClient = new UKeyWebSocketClient(clsid);
		this.ukeyWebSocketClient.onclose = (event: CloseEvent) => {
			if (this.onclose) {
				this.onclose(event);
			}
		};
		this.ukeyWebSocketClient.onerror = (event: Event) => {
			if (this.onerror) {
				this.onerror(event);
			}
		};
	}

	/**
	 * 校验十六进制报文的响应码，失败时填充错误信息
	 * 注意：无论响应码是否收录在错误码表中，只要非成功码都视为失败，
	 * 避免未收录的错误码被当作成功响应继续解析负载
	 * @param responseCode 响应码（大端序8位十六进制字符串）
	 * @param error 待填充的错误对象
	 * @returns 是否为失败响应（true 时调用方应返回失败响应）
	 */
	private fillErrorByResponseCode(responseCode: string, error: UKeyError): boolean {
		if (UKeyUtils.checkResponse(responseCode)) {
			return false;
		}
		const errorCode = getErrorCodeByHexString(responseCode);
		if (errorCode) {
			error.code = errorCode.code;
			error.message = errorCode.description;
			error.messageId = errorCode.messageId;
			error.value = errorCode.value;
		} else {
			// 错误码表中未收录的响应码，按实际码值返回（responseCode 已是大端序，直接解析）
			error.code = Number.parseInt(responseCode, 16);
			error.message = '未收录的错误码';
			error.messageId = 'unknown';
			error.value = '0x' + responseCode.toLowerCase();
		}
		return true;
	}

	/**
	 * 按十进制错误码填充错误信息（void 类方法的 response 为十进制数字符串）
	 * @param code 十进制错误码
	 * @param error 待填充的错误对象
	 */
	private fillErrorByCode(code: number, error: UKeyError): void {
		const errorCode = getErrorCodeByCode(code);
		if (errorCode) {
			error.code = errorCode.code;
			error.message = errorCode.description;
			error.messageId = errorCode.messageId;
			error.value = errorCode.value;
		} else {
			// 错误码表中未收录的错误码，按实际码值返回
			error.code = code;
			error.message = '未收录的错误码';
			error.messageId = 'unknown';
		}
	}

	/** 构造失败响应 */
	private createFaultResponse(
		ukeyResponse: UKeyWebSocketResponse,
		error: UKeyError = getDefaultErrorCode()
	): UKeyErrorResponse {
		return { ...ukeyResponse, success: false, error };
	}

	/** 构造成功响应 */
	private createSuccessResponse<T>(ukeyResponse: UKeyWebSocketResponse, data: T): UKeySuccessResponse<T> {
		return { ...ukeyResponse, success: true, data };
	}

	/**
	 * 统一处理返回十进制响应码的 void 类方法
	 */
	private handleVoidResponse(ukeyResponse: UKeyWebSocketResponse, operation: string): UKeyResponse<boolean> {
		const { result, response } = ukeyResponse;
		const error = getDefaultErrorCode();
		if (!result) {
			error.message = `${operation} error. `;
			return this.createFaultResponse(ukeyResponse, error);
		}
		if (UKeyUtils.checkCode(response)) {
			return this.createSuccessResponse(ukeyResponse, true);
		}
		// response 是一个10进制数，例如 167772165 -> 0x0a000005
		this.fillErrorByCode(Number.parseInt(response), error);
		return this.createFaultResponse(ukeyResponse, error);
	}

	/**
	 * 统一处理十六进制报文：校验传输结果和响应码，再交给 parse 解析负载。
	 * parse 返回 null 表示解析失败（应已填充 error.message）
	 */
	private handleHexResponse<T>(
		ukeyResponse: UKeyWebSocketResponse,
		operation: string,
		parse: (response: string, error: UKeyError) => T | null
	): UKeyResponse<T> {
		const { result, response } = ukeyResponse;
		const error = getDefaultErrorCode();
		if (!result) {
			error.message = `${operation} error. `;
			return this.createFaultResponse(ukeyResponse, error);
		}
		const responseCode = UKeyUtils.getResponseCode(response);
		if (this.fillErrorByResponseCode(responseCode, error)) {
			return this.createFaultResponse(ukeyResponse, error);
		}
		const data = parse(response, error);
		if (data === null) {
			return this.createFaultResponse(ukeyResponse, error);
		}
		return this.createSuccessResponse(ukeyResponse, data);
	}

	/**
	 * 解析名称列表负载：4 字节 size + NUL 分隔的 ASCII 名称，尾部补 00
	 */
	private parseNameList(response: string, error: UKeyError, operation: string): string[] | null {
		const size = UKeyUtils.hexToInt(response.substring(8, 16));
		if (Number.isNaN(size) || size < 1) {
			error.message = `${operation} error. size < 1`;
			return null;
		}
		return UKeyUtils.hexToAscii(response.substring(16, 16 + size * 2 - 4)).split('\0');
	}

	/**
	 * 解析 4 字节长度前缀的十六进制数据负载
	 */
	private parseLengthPrefixedData(
		response: string,
		error: UKeyError,
		operation: string,
		invalidLengthMessage: string,
		checkRet = false
	): string | null {
		if (checkRet && !UKeyUtils.checkCode(UKeyUtils.hexToInt(response.substring(0, 8)))) {
			error.message = `${operation} error. checkCode failed`;
			return null;
		}
		const length = UKeyUtils.hexToInt(response.substring(8, 16));
		if (Number.isNaN(length) || length < 1) {
			error.message = invalidLengthMessage;
			return null;
		}
		return response.substring(16, 16 + length * 2);
	}

	/**
	 * 初始化
	 * @param wsUrl WebSocket地址 wss://127.0.0.1:1237
	 */
	async init(wsUrl: string = 'wss://127.0.0.1:1237'): Promise<void> {
		return this.ukeyWebSocketClient.init(wsUrl);
	}
	/**
	 * 加载模块
	 */
	async loadModule(): Promise<UKeyWebSocketResponse> {
		return this.ukeyWebSocketClient.loadModule();
	}

	// 设备管理相关方法
	/**
	 * 枚举设备
	 * @param bPresent 是否只返回已连接的设备
	 * @returns Promise<UKeyResponse<string[]>>
	 */
	async enumDev(bPresent: boolean): Promise<UKeyResponse<string[]>> {
		return this.handleHexResponse(await this.ukeyWebSocketClient.enumDev(bPresent), 'EnumDev', (response, error) =>
			this.parseNameList(response, error, 'EnumDev')
		);
	}

	/**
	 * 连接设备
	 * @param devName 设备名称
	 * @returns Promise<UKeyResponse<number>>
	 */
	async connectDev(devName: string): Promise<UKeyResponse<number>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.connectDev(devName),
			'ConnectDev',
			(response, error) => {
				const ret = UKeyUtils.hexToInt(response.substring(0, 8));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'ConnectDev error. ret != 0x00';
					return null;
				}
				return UKeyUtils.hexToInt(response.substring(8, 16));
			}
		);
	}
	/**
	 * 断开设备连接
	 * @param devHandle 设备句柄
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async disConnectDev(devHandle: number): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(await this.ukeyWebSocketClient.disConnectDev(devHandle), 'DisconnectDev');
	}

	/**
	 * 设置设备标签
	 * @param devHandle 设备句柄
	 * @param label 标签
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async setLabel(devHandle: number, label: string): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(await this.ukeyWebSocketClient.setLabel(devHandle, label), 'SetLabel');
	}

	/**
	 * 获取设备信息
	 * @param devHandle 设备句柄
	 * @returns Promise<UKeyResponse<DevInfo>>
	 */
	async getDevInfo(devHandle: number): Promise<UKeyResponse<DevInfo>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.getDevInfo(devHandle),
			'GetDevInfo',
			(response, error) => {
				if (response == null || response.length < 396) {
					error.message = 'GetDevInfo error. Invalid response length';
					return null;
				}
				return {
					label: UKeyUtils.hexToAscii(response.substring(268, 332)),
					serialNumber: UKeyUtils.hexToAscii(response.substring(332, 396)),
				};
			}
		);
	}

	// 应用管理相关方法
	/**
	 * 枚举应用
	 * @param devHandle 设备句柄
	 * @returns Promise<UKeyResponse<string[]>>
	 */
	async enumApplication(devHandle: number): Promise<UKeyResponse<string[]>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.enumApplication(devHandle),
			'EnumApplication',
			(response, error) => this.parseNameList(response, error, 'EnumApplication')
		);
	}

	/**
	 * 打开应用
	 * @param devHandle 设备句柄
	 * @param appName 应用名称
	 * @returns Promise<UKeyResponse<number>>
	 */
	async openApplication(devHandle: number, appName: string): Promise<UKeyResponse<number>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.openApplication(devHandle, appName),
			'OpenApplication',
			(response, error) => {
				const ret = UKeyUtils.hexToInt(response.substring(0, 8));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'OpenApplication error. checkCode failed';
					return null;
				}
				return UKeyUtils.hexToInt(response.substring(8, 16));
			}
		);
	}

	/**
	 * 验证PIN
	 * @param appHandle 应用句柄
	 * @param pinType PIN类型 1-用户PIN 0-管理员PIN
	 * @param pinValue PIN值
	 * @returns Promise<UKeyPinResponse<boolean>>
	 */
	async verifyPIN(appHandle: number, pinType: number, pinValue: string): Promise<UKeyPinResponse<boolean>> {
		const ukeyResponse = await this.ukeyWebSocketClient.verifyPIN(appHandle, pinType, pinValue);
		const { result, response } = ukeyResponse;
		const error: UKeyPinError = {
			...getDefaultErrorCode(),
			remainingAttempts: -1,
		};

		const faultResponse: UKeyPinErrorResponse = { ...ukeyResponse, success: false, error };
		if (result) {
			const responseCode = UKeyUtils.getResponseCode(response); //0x0a000024 pin不正常
			if (this.fillErrorByResponseCode(responseCode, error)) {
				const remainingAttempts = UKeyUtils.hexToInt(response.substring(8, 16));
				error.remainingAttempts = Number.isNaN(remainingAttempts) ? -1 : remainingAttempts;
				return faultResponse;
			}
			const successResponse: UKeySuccessResponse<boolean> = {
				...ukeyResponse,
				success: true,
				data: true,
			};
			return successResponse;
		} else {
			error.message = 'VerifyPIN error. ';
		}
		return faultResponse;
	}
	/**
	 * 修改PIN
	 * @param appHandle 应用句柄
	 * @param pinType PIN类型 1-用户PIN 0-管理员PIN
	 * @param oldPinValue 旧PIN值
	 * @param newPinValue 新PIN值
	 * @returns Promise<UKeyPinResponse<boolean>>
	 */
	async changePIN(
		appHandle: number,
		pinType: number,
		oldPinValue: string,
		newPinValue: string
	): Promise<UKeyPinResponse<boolean>> {
		const ukeyResponse = await this.ukeyWebSocketClient.changePIN(appHandle, pinType, oldPinValue, newPinValue);
		const { result, response } = ukeyResponse;
		const error: UKeyPinError = {
			...getDefaultErrorCode(),
			remainingAttempts: -1,
		};

		const faultResponse: UKeyPinErrorResponse = { ...ukeyResponse, success: false, error };
		if (result) {
			const responseCode = UKeyUtils.getResponseCode(response); //0x0a000024 pin不正常
			if (this.fillErrorByResponseCode(responseCode, error)) {
				const remainingAttempts = UKeyUtils.hexToInt(response.substring(8, 16));
				error.remainingAttempts = Number.isNaN(remainingAttempts) ? -1 : remainingAttempts;
				return faultResponse;
			}

			const successResponse: UKeySuccessResponse<boolean> = {
				...ukeyResponse,
				success: true,
				data: true,
			};
			return successResponse;
		} else {
			error.message = 'ChangePIN error. ';
		}
		return faultResponse;
	}

	/**
	 * 关闭应用
	 * @param appHandle 应用句柄
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async closeApplication(appHandle: number): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(await this.ukeyWebSocketClient.closeApplication(appHandle), 'CloseApplication');
	}

	// 容器管理相关方法
	/**
	 * 枚举容器
	 * @param appHandle 应用句柄
	 * @returns Promise<UKeyResponse<string[]>>
	 */
	async enumContainer(appHandle: number): Promise<UKeyResponse<string[]>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.enumContainer(appHandle),
			'EnumContainer',
			(response, error) => this.parseNameList(response, error, 'EnumContainer')
		);
	}

	/**
	 * 创建容器
	 * @param appHandle 应用句柄
	 * @param conName 容器名称
	 * @returns Promise<UKeyResponse<number>>
	 */
	async createContainer(appHandle: number, conName: string): Promise<UKeyResponse<number>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.createContainer(appHandle, conName),
			'CreateContainer',
			(response, error) => {
				const ret = UKeyUtils.hexToInt(response.substring(0, 8));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'CreateContainer error. checkCode failed';
					return null;
				}
				return UKeyUtils.hexToInt(response.substring(8, 16));
			}
		);
	}

	/**
	 * 删除容器
	 * @param appHandle 应用句柄
	 * @param conName 容器名称
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async deleteContainer(appHandle: number, conName: string): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.deleteContainer(appHandle, conName),
			'DeleteContainer'
		);
	}

	/**
	 * 打开容器
	 * @param appHandle 应用句柄
	 * @param conName 容器名称
	 * @returns Promise<UKeyResponse<number>>
	 */
	async openContainer(appHandle: number, conName: string): Promise<UKeyResponse<number>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.openContainer(appHandle, conName),
			'OpenContainer',
			(response, error) => {
				const ret = UKeyUtils.hexToInt(response.substring(0, 8));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'OpenContainer error. checkCode failed';
					return null;
				}
				return UKeyUtils.hexToInt(response.substring(8, 16));
			}
		);
	}

	/**
	 * 关闭容器
	 * @param conHandle 容器句柄
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async closeContainer(conHandle: number): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(await this.ukeyWebSocketClient.closeContainer(conHandle), 'CloseContainer');
	}

	/**
	 * 获取容器类型
	 * @param conHandle 容器句柄
	 * @returns Promise<UKeyResponse<ContainerType>>
	 */
	async getContainerType(conHandle: number): Promise<UKeyResponse<ContainerType>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.getContainerType(conHandle),
			'GetContainerType',
			(response, error) => {
				const ret = UKeyUtils.hexToInt(response.substring(0, 8));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'GetContainerType error. checkCode failed';
					return null;
				}
				const typeValue = UKeyUtils.hexToInt(response.substring(8, 16));
				const labels = ['空容器', 'RSA容器', 'ECC容器'];
				const typeDesc = labels[typeValue] ?? '混沌状态';
				return { type: typeValue, label: typeDesc };
			}
		);
	}

	// 证书管理相关方法
	/**
	 * 导入证书
	 * @param conHandle 容器句柄
	 * @param keyType true表示签名证书，false表示加密证书
	 * @param hexCert 证书内容
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async importCertificate(conHandle: number, keyType: boolean, hexCert: string): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.importCertificate(conHandle, keyType, hexCert),
			'ImportCertificate'
		);
	}

	/**
	 * 导出证书
	 * @param conHandle 容器句柄
	 * @param keyType true表示签名证书，false表示加密证书
	 * @returns Promise<UKeyResponse<string>>
	 */
	async exportCertificate(conHandle: number, keyType: boolean): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.exportCertificate(conHandle, keyType),
			'ExportCertificate',
			(response, error) =>
				this.parseLengthPrefixedData(response, error, 'ExportCertificate', 'ExportCertificate error. size < 1')
		);
	}

	/**
	 * 导出公钥
	 * @param conHandle 容器句柄
	 * @param keyType true表示签名公钥，false表示加密公钥
	 * @returns Promise<UKeyResponse<string>>
	 */
	async exportPublicKey(conHandle: number, keyType: boolean): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.exportPublicKey(conHandle, keyType),
			'ExportPublicKey',
			(response, error) =>
				this.parseLengthPrefixedData(response, error, 'ExportPublicKey', 'ExportPublicKey error. size < 1')
		);
	}

	// 密钥生成相关方法
	/**
	 * 生成RSA密钥对
	 * @param conHandle 容器句柄
	 * @param bitLength 密钥长度
	 * @returns Promise<UKeyResponse<RsaPublicKeyBlob>>
	 */
	async genRSAKeyPair(conHandle: number, bitLength: RSAKeyLength): Promise<UKeyResponse<RsaPublicKeyBlob>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.genRSAKeyPair(conHandle, bitLength),
			'GenRSAKeyPair',
			(response, error) => {
				// 返回完整的响应，包含算法ID、密钥长度、模数和公钥指数等信息
				const algId = UKeyUtils.hexToInt(response.substring(8, 16));
				// bitLen 为密钥位长（如 2048），模数按位长换算的字节数右对齐截取
				const bitLen = UKeyUtils.hexToInt(response.substring(16, 24));
				if (Number.isNaN(bitLen) || bitLen < 1) {
					error.message = 'GenRSAKeyPair error. invalid key length';
					return null;
				}
				const byteLen = bitLen / 8;
				const modulus = response.substring(24 + 256 * 2 - byteLen * 2, 24 + 256 * 2);
				const publicExponent = response.substring(24 + 256 * 2, 24 + 256 * 2 + 8);
				return { algId: algId, bitLen: bitLen, modulus: modulus, publicExponent: publicExponent };
			}
		);
	}

	/**
	 * 导入RSA密钥对
	 * @param conHandle 容器句柄
	 * @param algId 加密算法ID
	 * @param hexSessionKeyEncryptedData  包装的私钥数据（十六进制字符串）会话密钥的密文数据
	 * @param hexRsaPriKeyEncryptedData 加密的数据（十六进制字符串）RSA加密密钥对的私钥的密文数据)
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async importRSAKeyPair(
		conHandle: number,
		algId: AlgorithmId,
		hexSessionKeyEncryptedData: string,
		hexRsaPriKeyEncryptedData: string
	): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.importRSAKeyPair(
				conHandle,
				algId,
				hexSessionKeyEncryptedData,
				hexRsaPriKeyEncryptedData
			),
			'ImportRSAKeyPair'
		);
	}
	/**
	 * RSA签名
	 * @param conHandle 容器句柄
	 * @param hexData 待签名数据的十六进制字符串
	 * @returns Promise<UKeyResponse<string>>
	 */
	async rsaSignData(conHandle: number, hexData: string): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.rsaSignData(conHandle, hexData),
			'RSASignData',
			(response, error) =>
				this.parseLengthPrefixedData(
					response,
					error,
					'RSASignData',
					'RSASignData error. invalid signature length'
				)
		);
	}

	/**
	 * 导出RSA会话密钥
	 * @param conHandle 容器句柄
	 * @param algId 加密算法ID
	 * @param hexPubKey 公钥的十六进制字符串
	 * @returns Promise<UKeyResponse<RsaSessionKey>>
	 */
	async rsaExportSessionKey(
		conHandle: number,
		algId: AlgorithmId,
		hexPubKey: string
	): Promise<UKeyResponse<RsaSessionKey>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.rsaExportSessionKey(conHandle, algId, hexPubKey),
			'RSAExportSessionKey',
			(response, error) => {
				// 响应头4字节为响应码，需按小端序转为整数后判断
				if (!UKeyUtils.checkCode(UKeyUtils.hexToInt(response.substring(0, 8)))) {
					error.message = 'RSAExportSessionKey error. response != 0x00';
					return null;
				}
				let index = 8;
				const sessionKey = UKeyUtils.hexToInt(response.substring(index, index + 8));
				index += 8;
				const datalen = UKeyUtils.hexToInt(response.substring(index, index + 8));
				index += 8;
				if (Number.isNaN(datalen) || datalen < 1) {
					error.message = 'RSAExportSessionKey error. invalid cipher length';
					return null;
				}
				const cipher = response.substring(index, index + datalen * 2);
				return { sessionKey, cipher };
			}
		);
	}

	/**
	 * 生成ECC密钥对
	 * @param conHandle 容器句柄
	 * @returns Promise<UKeyResponse<EccPublicKeyBlob>>
	 */
	async genECCKeyPair(conHandle: number): Promise<UKeyResponse<EccPublicKeyBlob>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.genECCKeyPair(conHandle),
			'GenECCKeyPair',
			(response) => {
				// 解析ECC公钥信息
				let index = 8;
				const bitLen = UKeyUtils.hexToInt(response.substring(index, index + 8));
				index += 8;
				const xCoordinate = response.substring(index, index + 128);
				index += 128;
				const yCoordinate = response.substring(index, index + 128);
				return { bitLen, xCoordinate, yCoordinate };
			}
		);
	}
	/**
	 * 导入ECC密钥对
	 * @param conHandle 容器句柄
	 * @param hexData 包含密钥对数据的十六进制字符
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async importECCKeyPair(conHandle: number, hexData: string): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.importECCKeyPair(conHandle, hexData),
			'ImportECCKeyPair'
		);
	}

	/**
	 * ECC签名
	 * @param conHandle 容器句柄
	 * @param hexData 待签名数据的十六进制字符串
	 * @returns Promise<UKeyResponse<EccSignatureBlob>>
	 */
	async eccSignData(conHandle: number, hexData: string): Promise<UKeyResponse<EccSignatureBlob>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.eccSignData(conHandle, hexData),
			'ECCSignData',
			(response) => {
				const r = response.substring(8, 8 + 64 * 2);
				const s = response.substring(8 + 64 * 2, 8 + 64 * 4);
				const signData = r.substring(64, 64 * 2) + s.substring(64, 64 * 2);
				return { r, s, signature: signData };
			}
		);
	}

	/**
	 *
	 * 导出ECC(SM2)会话密钥
	 * @param conHandle 容器句柄
	 * @param algId 加密算法ID
	 * @param hexPubKey 公钥的十六进制字符串
	 * @returns Promise<UKeyResponse<EccSessionKey>>
	 */
	async eccExportSessionKey(
		conHandle: number,
		algId: AlgorithmId,
		hexPubKey: string
	): Promise<UKeyResponse<EccSessionKey>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.eccExportSessionKey(conHandle, algId, hexPubKey),
			'ECCExportSessionKey',
			(response, error) => {
				let index = 8;
				const sessionKey = UKeyUtils.hexToInt(response.substring(index, index + 8));
				index += 8;
				const x = response.substring(index, index + 128);
				index += 128;

				const y = response.substring(index, index + 128);
				index += 128;

				const hash = response.substring(index, index + 64);
				index += 64;

				const len = UKeyUtils.hexToInt(response.substring(index, index + 8));
				index += 8;
				if (Number.isNaN(len) || len < 1) {
					error.message = 'ECCExportSessionKey error. invalid cipher length';
					return null;
				}
				const cipher = response.substring(index, index + len * 2);

				const cipherBlob: EccCipherBlob = {
					xCoordinate: x,
					yCoordinate: y,
					hash: hash,
					cipherLen: len,
					cipher: cipher,
				};
				return { sessionKey, cipherBlob };
			}
		);
	}

	// 加密解密相关方法
	/**
	 * 初始化加密会话
	 * @param sessionKey 会话密钥句柄
	 * @param hexEncParam 加密参数的十六进制字符串
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async encryptInit(sessionKey: number, hexEncParam: string): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.encryptInit(sessionKey, hexEncParam),
			'EncryptInit'
		);
	}

	/**
	 * 加密数据
	 * @param sessionKey 会话密钥句柄
	 * @param hexData 待加密数据的十六进制字符串
	 * @returns Promise<UKeyResponse<string>>
	 */
	async encrypt(sessionKey: number, hexData: string): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.encrypt(sessionKey, hexData),
			'Encrypt',
			(response, error) =>
				this.parseLengthPrefixedData(response, error, 'Encrypt', 'Encrypt error. invalid data length')
		);
	}

	/**
	 * 加密数据 要配合encryptFinal使用
	 * @param sessionKey 会话密钥句柄
	 * @param hexData 待加密数据的十六进制字符串
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async encryptUpdate(sessionKey: number, hexData: string): Promise<UKeyResponse<boolean>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.encryptUpdate(sessionKey, hexData),
			'EncryptUpdate',
			() => true
		);
	}

	/**
	 * 加密数据完成 要配合encryptUpdate使用
	 * @param sessionKey 会话密钥句柄
	 * @returns Promise<UKeyResponse<string>>
	 */
	async encryptFinal(sessionKey: number): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.encryptFinal(sessionKey),
			'EncryptFinal',
			(response, error) =>
				this.parseLengthPrefixedData(response, error, 'EncryptFinal', 'EncryptFinal error. invalid data length')
		);
	}

	// 摘要计算相关方法
	/**
	 * 初始化摘要计算
	 * @param devHandle 设备句柄
	 * @param algId 摘要算法ID
	 * @param hexPubKey 公钥的十六进制字符串
	 * @param signerId 签名者ID
	 * @returns Promise<UKeyResponse<number>>
	 */
	async digestInit(
		devHandle: number,
		algId: HashAlgId,
		hexPubKey: string,
		signerId: string
	): Promise<UKeyResponse<number>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.digestInit(devHandle, algId, hexPubKey, signerId),
			'DigestInit',
			(response) => UKeyUtils.hexToInt(response.substring(8, 16))
		);
	}

	/**
	 * 摘要计算
	 * @param hashHandle 摘要句柄
	 * @param hexData 待摘要数据的十六进制字符串
	 * @returns Promise<UKeyResponse<string>>
	 */
	async digest(hashHandle: number, hexData: string): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.digest(hashHandle, hexData),
			'Digest',
			(response, error) =>
				this.parseLengthPrefixedData(response, error, 'Digest', 'Digest error. invalid digest length')
		);
	}
	/**
	 * 分组摘要计算 要配合digestInit和digestFinal使用
	 * @param hashHandle 摘要句柄
	 * @param hexData 待摘要数据的十六进制字符串
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async digestUpdate(hashHandle: number, hexData: string): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.digestUpdate(hashHandle, hexData),
			'DigestUpdate'
		);
	}

	/**
	 * 摘要计算完成 要配合digestUpdate使用
	 * @param hashHandle 摘要句柄
	 * @returns Promise<UKeyResponse<string>>
	 */
	async digestFinal(hashHandle: number): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.digestFinal(hashHandle),
			'DigestFinal',
			(response, error) =>
				this.parseLengthPrefixedData(response, error, 'DigestFinal', 'Digest error. invalid digest length')
		);
	}

	// 通用方法
	/**
	 * 关闭句柄
	 * @param handle 句柄
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async closeHandle(handle: number): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(await this.ukeyWebSocketClient.closeHandle(handle), 'CloseHandle');
	}

	// 文件管理相关方法
	/**
	 * 枚举SK文件
	 * @param appHandle 应用句柄
	 * @returns Promise<UKeyResponse<string[]>>
	 */
	async enumSKFile(appHandle: number): Promise<UKeyResponse<string[]>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.enumSKFile(appHandle),
			'EnumSKFile',
			(response, error) => this.parseNameList(response, error, 'EnumSKFile')
		);
	}
	/**
	 * 删除SK文件
	 * @param appHandle 应用句柄
	 * @param fileName 文件名
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async deleteSKFile(appHandle: number, fileName: string): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.deleteSKFile(appHandle, fileName),
			'DeleteSKFile'
		);
	}

	/**
	 * 获取SK文件信息
	 * @param appHandle 应用句柄
	 * @param fileName 文件名
	 * @returns Promise<UKeyResponse<FileAttribute>>
	 */
	async getSKFileInfo(appHandle: number, fileName: string): Promise<UKeyResponse<FileAttribute>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.getSKFileInfo(appHandle, fileName),
			'GetSKFileInfo',
			(response, error) => {
				let indexStart = 0,
					indexEnd = 4 * 2;
				const ret = UKeyUtils.hexToInt(response.substring(indexStart, indexEnd));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'GetSKFileInfo error. checkCode failed';
					return null;
				}
				indexStart = indexEnd;
				indexEnd = indexStart + 32 * 2;
				const fileName = UKeyUtils.hexToAscii(response.substring(indexStart, indexEnd));
				indexStart = indexEnd;
				indexEnd = indexStart + 4 * 2;
				const fileSize = UKeyUtils.hexToInt(response.substring(indexStart, indexEnd));
				indexStart = indexEnd;
				indexEnd = indexStart + 4 * 2;
				const readRights = UKeyUtils.hexToInt(response.substring(indexStart, indexEnd));
				indexStart = indexEnd;
				indexEnd = indexStart + 4 * 2;
				const writeRights = UKeyUtils.hexToInt(response.substring(indexStart, indexEnd));

				return {
					fileName,
					fileSize,
					readRights,
					writeRights,
				};
			}
		);
	}

	/**
	 * 创建SK文件
	 * @param appHandle 应用句柄
	 * @param fileName 文件名
	 * @param fileSize 文件大小
	 * @param read 读权限
	 * @param ulFileWRight 写权限
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async createSKFile(
		appHandle: number,
		fileName: string,
		fileSize: number,
		read: number,
		ulFileWRight: number
	): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.createSKFile(appHandle, fileName, fileSize, read, ulFileWRight),
			'CreateSKFile'
		);
	}

	/**
	 * 读取SK文件
	 * @param appHandle 应用句柄
	 * @param fileName 文件名
	 * @param offset 偏移
	 * @param length 长度
	 * @returns Promise<UKeyResponse<string>>
	 */
	async readSKFile(
		appHandle: number,
		fileName: string,
		offset: number,
		length: number
	): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.readSKFile(appHandle, fileName, offset, length),
			'ReadSKFile',
			(response, error) => {
				const ret = UKeyUtils.hexToInt(response.substring(0, 8));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'ReadSKFile error. checkCode failed';
					return null;
				}
				const realReadSize = UKeyUtils.hexToInt(response.substring(8, 16));
				if (Number.isNaN(realReadSize) || realReadSize < 1) {
					error.message = 'ReadSKFile error. size < 1';
					return null;
				}
				return response.substring(16, 16 + realReadSize * 2);
			}
		);
	}

	/**
	 * 写SK文件
	 * @param appHandle 应用句柄
	 * @param fileName 文件名
	 * @param offset 偏移
	 * @param data 数据
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async writeSKFile(
		appHandle: number,
		fileName: string,
		offset: number,
		data: string
	): Promise<UKeyResponse<boolean>> {
		return this.handleVoidResponse(
			await this.ukeyWebSocketClient.writeSKFile(appHandle, fileName, offset, data),
			'WriteSKFile'
		);
	}

	/**
	 * 生成随机数
	 * @param devHandle 设备句柄
	 * @param length 长度
	 * @returns Promise<UKeyResponse<string>>
	 */
	async genRandomData(devHandle: number, length: number): Promise<UKeyResponse<string>> {
		return this.handleHexResponse(
			await this.ukeyWebSocketClient.genRandomData(devHandle, length),
			'GenRandomData',
			(response, error) => {
				const ret = UKeyUtils.hexToInt(response.substring(0, 8));
				if (!UKeyUtils.checkCode(ret)) {
					error.message = 'GenRandomData error. checkCode failed';
					return null;
				}
				const genSize = UKeyUtils.hexToInt(response.substring(8, 16));
				if (Number.isNaN(genSize) || genSize < 1) {
					error.message = 'GenRandomData error. size < 1';
					return null;
				}
				return response.substring(16, 16 + genSize * 2);
			}
		);
	}
	/**
	 * 释放资源
	 * @returns Promise<UKeyResponse<boolean>>
	 */
	async close(): Promise<UKeyResponse<boolean>> {
		const result = await this.ukeyWebSocketClient.close();
		return { success: true, data: true, ...result };
	}
}

export { UKeyClient };

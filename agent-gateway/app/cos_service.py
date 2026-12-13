"""COS 凭证：编辑器直传用的 STS 临时密钥 + 供 WaveSpeed 拉取的预签名 GET URL。

桶为私有读（未签名直链 403），因此两条路径分开：
- 上传：签发限定 opencut-stt/ 前缀的 STS 临时密钥，浏览器用 cos-js-sdk-v5 直传，
  音频字节不经过 gateway。
- 读取：服务端用永久密钥签预签名 GET，交给 WaveSpeed 拉取。
"""

from qcloud_cos import CosConfig, CosS3Client
from sts.sts import Sts

from . import config

# 只放行上传所需动作；不给 GetBucket/GetObject，避免临时密钥被用于列举或读取整桶
_UPLOAD_ACTIONS = [
    "name/cos:PutObject",
    "name/cos:PostObject",
    "name/cos:InitiateMultipartUpload",
    "name/cos:ListMultipartUploads",
    "name/cos:ListParts",
    "name/cos:UploadPart",
    "name/cos:CompleteMultipartUpload",
]

_client: CosS3Client | None = None


def _require_permanent_secret() -> None:
    if not config.COS_SECRET_ID or not config.COS_SECRET_KEY:
        raise ValueError("COS_SECRET_ID 或 COS_SECRET_KEY 未配置")


def get_upload_credential() -> dict:
    """签发限定 opencut-stt/ 前缀的 STS 临时密钥，供编辑器直传 COS。"""
    _require_permanent_secret()
    sts = Sts(
        {
            "url": "https://sts.tencentcloudapi.com/",
            "domain": "sts.tencentcloudapi.com",
            "duration_seconds": config.COS_STS_DURATION_SECONDS,
            "secret_id": config.COS_SECRET_ID,
            "secret_key": config.COS_SECRET_KEY,
            "bucket": config.COS_BUCKET,
            "region": config.COS_REGION,
            "allow_prefix": [f"{config.COS_TRANSCRIBE_PREFIX}/*"],
            "allow_actions": _UPLOAD_ACTIONS,
        }
    )
    return dict(sts.get_credential())


def _get_client() -> CosS3Client:
    global _client
    if _client is None:
        _require_permanent_secret()
        _client = CosS3Client(
            CosConfig(
                SecretId=config.COS_SECRET_ID,
                SecretKey=config.COS_SECRET_KEY,
                Token=None,
                Scheme="https",
                Region=config.COS_REGION,
            )
        )
    return _client


def get_presigned_url(key: str, expired: int | None = None) -> str:
    """用永久密钥签预签名 GET URL，供 WaveSpeed 拉取已上传的音频。"""
    return _get_client().get_presigned_url(
        Method="GET",
        Bucket=config.COS_BUCKET,
        Key=key,
        Expired=expired if expired is not None else config.COS_SIGNED_URL_EXPIRED_SECONDS,
    )

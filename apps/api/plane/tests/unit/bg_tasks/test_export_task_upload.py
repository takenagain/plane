# Copyright (c) 2023-present Plane Software, Inc. and contributors
# SPDX-License-Identifier: AGPL-3.0-only
# See the LICENSE file for details.

"""upload_to_s3: the export is uploaded as a private object, reachable only through
the presigned URL, under a key that carries the full export token."""

import io
from unittest.mock import patch

import pytest

from plane.bgtasks.export_task import upload_to_s3
from plane.db.models import ExporterHistory
from plane.settings.storage import S3Storage

pytestmark = pytest.mark.unit


@pytest.mark.django_db
@pytest.mark.parametrize("use_minio", [True, False])
def test_export_upload_is_private_and_keyed_by_full_token(settings, workspace, create_user, use_minio):
    settings.USE_MINIO = use_minio
    settings.AWS_S3_URL_PROTOCOL = "http:"
    settings.AWS_S3_CUSTOM_DOMAIN = "localhost/uploads"
    exporter = ExporterHistory.objects.create(workspace=workspace, initiated_by=create_user, provider="json")

    # upload_to_s3 goes through S3Storage.upload_export_zip, which builds its own upload/download clients
    with patch.object(S3Storage, "_build_s3_client") as build_client:
        client = build_client.return_value
        client.generate_presigned_url.return_value = "https://example.com/export.zip"
        upload_to_s3(io.BytesIO(b"zip"), workspace.id, exporter.token, workspace.slug)

    key = client.upload_fileobj.call_args.args[2]
    assert exporter.token in key
    assert "ACL" not in client.upload_fileobj.call_args.kwargs["ExtraArgs"]
    exporter.refresh_from_db()
    assert exporter.key == key
    assert exporter.status == "completed"


@pytest.mark.django_db
@pytest.mark.parametrize("aws_region, region_name", [("ap-southeast-1", "ap-southeast-1"), ("", None)])
def test_export_client_with_endpoint_signs_for_the_configured_region(
    monkeypatch, workspace, create_user, aws_region, region_name
):
    endpoint_url = "https://s3.ap-southeast-1.amazonaws.com"
    monkeypatch.setenv("USE_MINIO", "0")
    monkeypatch.setenv("AWS_S3_ENDPOINT_URL", endpoint_url)
    monkeypatch.setenv("AWS_REGION", aws_region)
    exporter = ExporterHistory.objects.create(workspace=workspace, initiated_by=create_user, provider="json")

    with patch("plane.settings.storage.boto3") as boto3:
        boto3.client.return_value.generate_presigned_url.return_value = "https://example.com/export.zip"
        upload_to_s3(io.BytesIO(b"zip"), workspace.id, exporter.token, workspace.slug)

    # the last clients built are the export's own upload and download clients
    for call in boto3.client.call_args_list[-2:]:
        assert call.kwargs["endpoint_url"] == endpoint_url
        assert call.kwargs.get("region_name") == region_name

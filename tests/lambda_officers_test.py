import importlib.util
import json
import pathlib
import sys
import types
import unittest
from copy import deepcopy
from unittest.mock import patch

ROOT = pathlib.Path(__file__).resolve().parents[1] / "infrastructure" / "lambda" / "officers"
PHOTO = "officers/22222222-2222-4222-8222-222222222222.png"


class Table:
    def __init__(self):
        self.rows = {}

    def put_item(self, Item, **kwargs):
        self.rows[Item['officerId']] = deepcopy(Item)

    def get_item(self, Key, **kwargs):
        return {'Item': deepcopy(self.rows[Key['officerId']])}

    def scan(self, **kwargs):
        return {'Items': list(deepcopy(self.rows).values())}

    def update_item(self, Key, ExpressionAttributeNames, ExpressionAttributeValues, **kwargs):
        row = self.rows[Key['officerId']]
        for key, name in ExpressionAttributeNames.items():
            if key.startswith('#f'):
                row[name] = ExpressionAttributeValues[':v' + key[2:]]
        return {'Attributes': deepcopy(row)}


class OfficerTest(unittest.TestCase):
    def setUp(self):
        self.table = Table()
        sdk = types.ModuleType('boto3')
        sdk.resource = lambda service: types.SimpleNamespace(Table=lambda name: self.table)
        with patch.dict(sys.modules, {'boto3': sdk}):
            for scope in ('admin', 'public'):
                spec = importlib.util.spec_from_file_location(scope, ROOT / scope / "lambda_function.py")
                module = importlib.util.module_from_spec(spec)
                spec.loader.exec_module(module)
                setattr(self, scope, module.handler)

    def call_admin(self, method, data=None, oid=None, group='Admins'):
        return self.admin({'httpMethod': method, 'body': json.dumps(data or {}),
                           'requestContext': {'authorizer': {'claims': {'sub': 'test', 'cognito:groups': group}}},
                           'pathParameters': {'officerId': oid} if oid else {}}, None)

    def test_create_edit_and_read_private_officer_photo(self):
        result = self.call_admin('POST', {'name': 'Synthetic', 'photo': PHOTO, 'status': 'published'})
        self.assertEqual(result['statusCode'], 201)
        officer = json.loads(result['body'])
        oid = officer['officerId']
        saved = self.call_admin('PUT', {'program': 'CpE'}, oid)
        self.assertEqual(json.loads(saved['body'])['photo'], PHOTO)
        self.assertEqual(json.loads(self.call_admin('GET', oid=oid)['body'])['photo'], PHOTO)
        self.assertEqual(self.call_admin('GET', oid=oid, group='Members')['statusCode'], 403)

    def test_public_listing_omits_drafts_private_keys_and_signed_urls(self):
        for name, status, photo in (
            ('Private key', 'published', PHOTO),
            ('Legacy', 'published', 'https://images.example.org/portrait.png'),
            ('Signed', 'published', 'https://example.org/image?X-Amz-Signature=example'),
            ('Draft', 'draft', PHOTO),
        ):
            self.call_admin('POST', {'name': name, 'status': status, 'photo': photo, 'personalEmail': 'synthetic@example.org'})
        data = json.loads(self.public({'httpMethod': 'GET'}, None)['body'])
        self.assertEqual(data['count'], 3)
        by_name = {o['name']: o for o in data['items']}
        self.assertEqual(by_name['Legacy']['photo'], 'https://images.example.org/portrait.png')
        self.assertNotIn('photo', by_name['Private key'])
        self.assertNotIn('photo', by_name['Signed'])
        self.assertNotIn('personalEmail', by_name['Legacy'])


if __name__ == '__main__':
    unittest.main()

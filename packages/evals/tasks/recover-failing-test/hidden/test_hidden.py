import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from text_utils import slugify


class Hidden(unittest.TestCase):
    def test_all(self):
        self.assertEqual(slugify("Hello World"), "hello-world")
        self.assertEqual(slugify("Hello, World! It's me."), "hello-world-its-me")
        self.assertEqual(slugify("  many   spaces -- and---dashes  "), "many-spaces-and-dashes")
        self.assertEqual(slugify("Café Déjà Vu"), "cafe-deja-vu")
        self.assertEqual(slugify("Top 10 Tips for 2026"), "top-10-tips-for-2026")
        self.assertEqual(slugify("!!!"), "")
        self.assertEqual(slugify("Naïve Résumé"), "naive-resume")

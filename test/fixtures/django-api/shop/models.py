from django.contrib.auth.models import AbstractUser
from django.db import models


class Customer(AbstractUser):
    phone = models.CharField(max_length=20, blank=True)


class TimeStamped(models.Model):
    created = models.DateTimeField(auto_now_add=True)

    class Meta:
        abstract = True


class Product(TimeStamped):
    name = models.CharField(max_length=100)
    stock = models.IntegerField(default=0)

    class Meta:
        db_table = "catalog_products"


class Order(TimeStamped):
    customer = models.ForeignKey(Customer, on_delete=models.CASCADE)
    product = models.ForeignKey("Product", on_delete=models.PROTECT)
    qty = models.PositiveIntegerField()
